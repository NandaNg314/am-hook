/**
 * utils/mp4Stream.mjs
 *
 * 低内存、全流式 MP4 处理与缓存工具集：
 * 1. ByteBoundedLruCache：按条目数 + 总字节数双上限的 LRU 缓存（解决封面缓存按条数不限字节导致的 OOM）
 * 2. downloadUrlToFileWithDec3：HTTP 音频流直接落盘，同时仅截取头部 <=512KiB 提取 Atmos `dec3`
 * 3. scanTopLevelMp4Boxes：只读每个 box 8/16B 头跳过 mdat，零拷贝遍历顶层 MP4 box 表
 * 4. defragAndTagMp4File：先 ffmpeg -c copy +faststart，再只读头部 moov 一次完成
 *    restoreAtmosDec3 + stripBitrateBox + tagMp4 + validateDefragged，最后流式拼接 mdat 落盘
 * 5. allocateExclusivePath：异步原子 `wx` 排他占位，彻底避免 `writeFileSync` 阻塞事件循环与并发覆盖
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** 抓取 `dec3` 时仅缓冲文件最开头的字节上限（HLS fMP4 init moov 通常 < 32 KiB） */
const DEC3_HEAD_CAPTURE_BYTES = 512 * 1024;
/** 允许走“仅读头部前缀”快路径的 moov 前缀上限，防止异常超大头拖垮堆内存 */
const MAX_FAST_PREFIX_BYTES = 64 * 1024 * 1024;

/**
 * 获取安全的临时目录：Linux 保持 `/tmp` 与现役服务/磁盘守卫一致，Windows 回退系统临时目录以便本地测试。
 */
export function resolveWorkTmpDir() {
  if (process.env.AM_CLOUD_TMPDIR) return process.env.AM_CLOUD_TMPDIR;
  return process.platform === 'win32' ? os.tmpdir() : '/tmp';
}

/**
 * 双上限（条数 + 总字节）TTL LRU 缓存。
 * 单条超过 `maxEntryBytes` 时直接跳过入缓存，避免一张超大图把整个缓存池冲空。
 */
export class ByteBoundedLruCache {
  constructor({
    maxItems = 200,
    maxBytes = 32 * 1024 * 1024,
    maxEntryBytes = 8 * 1024 * 1024,
    ttlMs = 3600000
  } = {}) {
    this.maxItems = Math.max(1, Number(maxItems) || 200);
    this.maxBytes = Math.max(1024, Number(maxBytes) || 32 * 1024 * 1024);
    this.maxEntryBytes = Math.max(1024, Number(maxEntryBytes) || 8 * 1024 * 1024);
    this.ttlMs = Math.max(1000, Number(ttlMs) || 3600000);
    this.map = new Map();
    this.totalBytes = 0;
  }

  get(key, now = Date.now()) {
    const item = this.map.get(key);
    if (!item) return null;
    if (now >= item.expiresAt) {
      this._deleteEntry(key, item);
      return null;
    }
    this.map.delete(key);
    this.map.set(key, item);
    return item.buf;
  }

  set(key, buf, now = Date.now()) {
    if (!buf || typeof buf.byteLength !== 'number') return false;
    const size = buf.byteLength;
    if (size === 0 || size > this.maxEntryBytes || size > this.maxBytes) {
      // 超大单图不入常驻缓存，若已有旧条目则移除避免陈旧数据滞留
      const existing = this.map.get(key);
      if (existing) this._deleteEntry(key, existing);
      return false;
    }
    const existing = this.map.get(key);
    if (existing) this._deleteEntry(key, existing);

    while (this.map.size >= this.maxItems || this.totalBytes + size > this.maxBytes) {
      const oldest = this.map.entries().next();
      if (oldest.done) break;
      this._deleteEntry(oldest.value[0], oldest.value[1]);
    }
    this.map.set(key, { buf, size, expiresAt: now + this.ttlMs });
    this.totalBytes += size;
    return true;
  }

  pruneExpired(now = Date.now()) {
    let removed = 0;
    for (const [key, item] of this.map.entries()) {
      if (now >= item.expiresAt) {
        this._deleteEntry(key, item);
        removed++;
      }
    }
    return removed;
  }

  clear() {
    this.map.clear();
    this.totalBytes = 0;
  }

  stats() {
    return {
      items: this.map.size,
      bytes: this.totalBytes,
      maxItems: this.maxItems,
      maxBytes: this.maxBytes
    };
  }

  _deleteEntry(key, item) {
    this.map.delete(key);
    this.totalBytes = Math.max(0, this.totalBytes - item.size);
  }
}

/**
 * 从文件头部最多读取 `maxBytes` 字节（用于在不读入整首文件的前提下提取 `dec3`）。
 */
export async function readFileHead(filePath, maxBytes = DEC3_HEAD_CAPTURE_BYTES) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const len = Math.min(st.size, maxBytes);
    if (len <= 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(len);
    let offset = 0;
    while (offset < len) {
      const { bytesRead } = await fh.read(buf, offset, len - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return offset === len ? buf : buf.subarray(0, offset);
  } finally {
    await fh.close();
  }
}

/**
 * 将 HTTP 音频响应流直接写入本地文件（恒定 ~64KB 内存），
 * 同时顺手截取前 <=512KiB 调用 `extractDec3Box` 提取 Atmos JOC 标志。
 */
export async function downloadUrlToFileWithDec3(url, outPath, { signal, extractDec3Box } = {}) {
  const res = await fetch(url, { signal });
  if (!res.ok) {
    throw new Error(`获取音频流失败: HTTP ${res.status}`);
  }
  if (!res.body) {
    throw new Error('获取音频流失败: 响应体为空');
  }

  const headChunks = [];
  let headLen = 0;
  let totalBytes = 0;

  const ws = fs.createWriteStream(outPath, { highWaterMark: 256 * 1024 });
  const nodeReadable = Readable.fromWeb(res.body);

  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (err) {
          nodeReadable.destroy();
          ws.destroy();
          reject(err);
        } else {
          resolve();
        }
      };

      ws.on('error', done);
      ws.on('finish', () => done());
      nodeReadable.on('error', done);

      nodeReadable.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (extractDec3Box && headLen < DEC3_HEAD_CAPTURE_BYTES) {
          const take = Math.min(buf.length, DEC3_HEAD_CAPTURE_BYTES - headLen);
          headChunks.push(take === buf.length ? Buffer.from(buf) : Buffer.from(buf.subarray(0, take)));
          headLen += take;
        }
        if (!ws.write(buf)) {
          nodeReadable.pause();
          ws.once('drain', () => nodeReadable.resume());
        }
      });

      nodeReadable.on('end', () => ws.end());
    });
  } catch (err) {
    try { await fs.promises.unlink(outPath); } catch {}
    throw err;
  }

  let srcDec3 = null;
  if (extractDec3Box && headChunks.length) {
    try {
      const headBuf = headChunks.length === 1 ? headChunks[0] : Buffer.concat(headChunks, headLen);
      const found = extractDec3Box(headBuf);
      // 拷贝出独立的几十字节 Buffer，让 512KiB 头部缓冲可立即被 GC 回收
      if (found && found.length) srcDec3 = Buffer.from(found);
    } catch {
      srcDec3 = null;
    }
  }
  headChunks.length = 0;

  return { filePath: outPath, size: totalBytes, srcDec3 };
}

/**
 * 只读顶层 MP4 box 表：逐个读取 8/16 字节 box header 并 seek 跳过负载（绝不读取 mdat）。
 */
export async function scanTopLevelMp4Boxes(filePath) {
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const st = await fh.stat();
    const fileSize = st.size;
    const boxes = [];
    const hdrBuf = Buffer.allocUnsafe(16);
    let pos = 0;

    while (pos + 8 <= fileSize) {
      const want = Math.min(16, fileSize - pos);
      const { bytesRead } = await fh.read(hdrBuf, 0, want, pos);
      if (bytesRead < 8) break;

      let size = hdrBuf.readUInt32BE(0);
      const kind = hdrBuf.toString('latin1', 4, 8);
      let hdr = 8;
      if (size === 1) {
        if (bytesRead < 16) break;
        size = Number(hdrBuf.readBigUInt64BE(8));
        hdr = 16;
      } else if (size === 0) {
        size = fileSize - pos;
      }
      if (!Number.isFinite(size) || size < hdr || pos + size > fileSize) break;

      boxes.push({ kind, pos, size, hdr });
      pos += size;
    }

    return { fileSize, boxes };
  } finally {
    await fh.close();
  }
}

/**
 * 读取文件的精确字节区间 [start, start + length)。
 */
async function readFileSlice(filePath, start, length) {
  if (length <= 0) return Buffer.alloc(0);
  const fh = await fs.promises.open(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await fh.read(buf, offset, length - offset, start + offset);
      if (bytesRead <= 0) {
        throw new Error(`读取 MP4 区间意外到达 EOF: offset=${start + offset}, expected=${length}`);
      }
      offset += bytesRead;
    }
    return buf;
  } finally {
    await fh.close();
  }
}

/**
 * 将 `srcPath` 的 [start, end) 字节区间按单个复用 256KiB 缓冲流式追加到已打开的 `WriteStream`。
 * 复用单块缓冲并等待每块 write 回调落盘后再读取下一块，恒定 ~256KiB 堆外内存占用，
 * 避免 `createReadStream` 每块新分 256KiB ArrayBuffer 在 GC 触发前累积 1x 文件大小峰值。
 */
async function pipeFileRangeToStream(srcPath, start, end, destStream) {
  if (end <= start) return;
  const CHUNK_SIZE = 256 * 1024;
  const buf = Buffer.allocUnsafe(CHUNK_SIZE);
  const fh = await fs.promises.open(srcPath, 'r');
  try {
    let pos = start;
    while (pos < end) {
      const toRead = Math.min(CHUNK_SIZE, end - pos);
      const { bytesRead } = await fh.read(buf, 0, toRead, pos);
      if (bytesRead <= 0) {
        throw new Error(`流式追加 MP4 区间意外到达 EOF: offset=${pos}, expectedEnd=${end}`);
      }
      const slice = bytesRead === CHUNK_SIZE ? buf : buf.subarray(0, bytesRead);
      await new Promise((resolve, reject) => {
        const onErr = (err) => {
          destStream.removeListener('error', onErr);
          reject(err);
        };
        destStream.once('error', onErr);
        destStream.write(slice, (err) => {
          destStream.removeListener('error', onErr);
          if (err) reject(err);
          else resolve();
        });
      });
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

function makeFakeMdatHeader(hdrLen) {
  if (hdrLen === 16) {
    const b = Buffer.alloc(16);
    b.writeUInt32BE(1, 0);
    b.write('mdat', 4, 'latin1');
    b.writeBigUInt64BE(16n, 8);
    return b;
  }
  const b = Buffer.alloc(8);
  b.writeUInt32BE(8, 0);
  b.write('mdat', 4, 'latin1');
  return b;
}

function asBufferView(arr) {
  if (Buffer.isBuffer(arr)) return arr;
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

/**
 * 在仅含 `[0, mdat.pos)` 的前缀缓冲（末尾拼虚拟空 `mdat` 头）上依次执行：
 * `restoreAtmosDec3` → `stripBitrateBox` → `tagMp4` → `validateDefragged`。
 * 三步累计的 `stco`/`co64` 平移量严格等于 `newPrefix.length - origPrefixLen`。
 */
export function patchMp4PrefixInMemory(
  prefixBuf,
  origMdatHdr,
  { srcDec3 = null, tags = null, restoreAtmosDec3, stripBitrateBox, tagMp4, validateDefragged }
) {
  const fakeHdrLen = origMdatHdr === 16 ? 16 : 8;
  const fakeMdat = makeFakeMdatHeader(fakeHdrLen);
  let work = Buffer.concat([prefixBuf, fakeMdat]);

  if (srcDec3 && restoreAtmosDec3) {
    try {
      const fixed = restoreAtmosDec3(work, srcDec3);
      if (fixed !== work) {
        work = asBufferView(fixed);
        console.log('[Cloud-Transfer] 已补回 dec3 JOC 扩展字节（Dolby Atmos 标志）');
      }
    } catch (e) {
      console.warn('[Cloud-Transfer] 恢复 Atmos dec3 失败 (非致命):', e.message);
    }
  }

  if (stripBitrateBox) {
    try {
      const noBtrt = stripBitrateBox(work);
      if (noBtrt !== work) {
        work = asBufferView(noBtrt);
        console.log('[Cloud-Transfer] 已剥除 btrt，stsd 恢复 Apple 原生形态');
      }
    } catch (e) {
      console.warn('[Cloud-Transfer] 剥除 btrt 失败 (非致命):', e.message);
    }
  }

  if (tags && tagMp4) {
    const tagged = tagMp4(work, tags);
    if (tagged !== work) {
      work = asBufferView(tagged);
    }
  }

  if (validateDefragged) {
    const problem = validateDefragged(work);
    if (problem) {
      throw new Error(`解碎片产物结构异常（${problem}），拒绝交付损坏文件`);
    }
  }

  if (work.length < fakeHdrLen) {
    throw new Error('MP4 头部修补后长度异常');
  }
  return work.subarray(0, work.length - fakeHdrLen);
}

/**
 * 端到端文件级流式解碎片 + 头部修补 + 标签注入，直接输出到 `outPath`（全过程绝不把 mdat 读进 RAM）。
 *
 * 相比旧的 `tagMp4(RAM) -> write tmpIn -> ffmpeg -> readFile(RAM) -> restoreDec3(RAM) -> stripBtrt(RAM) -> writeFileSync`:
 * - 内存峰值从 3~5 倍整曲大小（Hi-Res 可达 500–700 MiB）降到恒定 < 15 MiB（仅 moov + 封面）
 * - 规避了 ffmpeg 处理 covr 封面流/改写 udta 的风险，且输入临时文件可在调用方尽早删除
 *
 * @returns {Promise<{ filePath: string, size: number }>}
 */
export async function defragAndTagMp4File(
  inPath,
  outPath,
  {
    srcDec3 = null,
    tags = null,
    restoreAtmosDec3,
    stripBitrateBox,
    tagMp4,
    validateDefragged,
    ffmpegPath = 'ffmpeg',
    tmpDir = resolveWorkTmpDir(),
    unlinkInputAfterFfmpeg = false
  }
) {
  // Private per-call scratch directory (0700, unpredictable): eliminates the
  // classic predictable-/tmp-name symlink attack and guarantees cleanup even
  // when ffmpeg or the write path fails midway.
  let tmpWorkDir = null;
  try {
    tmpWorkDir = await fs.promises.mkdtemp(path.join(tmpDir, 'am_defrag_out_'));
    const tmpDefrag = path.join(tmpWorkDir, 'defrag.m4a');

    // 1. 先做纯音频解碎片重封装，生成标准 Progressive +faststart MP4（moov 位于最前）
    await execFileAsync(
      ffmpegPath,
      [
        '-y',
        '-v', 'error',
        '-i', inPath,
        '-map', '0:a',
        '-map', '0:v?',
        '-c', 'copy',
        '-movflags', '+faststart',
        '-f', 'mp4',
        tmpDefrag
      ],
      { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }
    );

    // ffmpeg 成功后输入源文件已完成使命，立即删除以削峰临时盘占用
    if (unlinkInputAfterFfmpeg) {
      try { await fs.promises.unlink(inPath); } catch {}
    }

    // 2. 扫描顶层 box 表（零 mdat 读取）
    const { fileSize, boxes } = await scanTopLevelMp4Boxes(tmpDefrag);
    const kinds = boxes.map((b) => b.kind);
    if (!kinds.includes('moov')) throw new Error('解碎片产物结构异常（缺少 moov），拒绝交付损坏文件');
    if (kinds.includes('moof')) throw new Error('解碎片产物结构异常（仍残留 moof 分片），拒绝交付损坏文件');
    if (!kinds.includes('mdat')) throw new Error('解碎片产物结构异常（缺少 mdat），拒绝交付损坏文件');

    const moovBox = boxes.find((b) => b.kind === 'moov');
    const mdatBox = boxes.find((b) => b.kind === 'mdat');

    // 3. 按布局分别流式写出最终文件
    const ws = fs.createWriteStream(outPath, { highWaterMark: 256 * 1024 });
    try {
      if (moovBox.pos < mdatBox.pos && mdatBox.pos <= MAX_FAST_PREFIX_BYTES) {
        // 快路径（99.9% 的 +faststart 产物）：只读 [0, mdat.pos) 前缀，一次修补完 moov，流式追加 mdat 及尾部
        const prefixBuf = await readFileSlice(tmpDefrag, 0, mdatBox.pos);
        const patchedPrefix = patchMp4PrefixInMemory(prefixBuf, mdatBox.hdr, {
          srcDec3,
          tags,
          restoreAtmosDec3,
          stripBitrateBox,
          tagMp4,
          validateDefragged
        });

        await new Promise((resolve, reject) => {
          ws.once('error', reject);
          if (ws.write(patchedPrefix)) {
            ws.removeListener('error', reject);
            resolve();
          } else {
            ws.once('drain', () => {
              ws.removeListener('error', reject);
              resolve();
            });
          }
        });
        await pipeFileRangeToStream(tmpDefrag, mdatBox.pos, fileSize, ws);
      } else if (moovBox.pos > mdatBox.pos && moovBox.size <= MAX_FAST_PREFIX_BYTES) {
        // 兜底慢路径（罕见 moov 在 mdat 后）：mdat 偏移不受影响，单独修补 moov 并按序流式拼接
        const moovOnly = await readFileSlice(tmpDefrag, moovBox.pos, moovBox.size);
        let patchedMoov = moovOnly;
        if (srcDec3 && restoreAtmosDec3) {
          try { patchedMoov = asBufferView(restoreAtmosDec3(patchedMoov, srcDec3)); } catch {}
        }
        if (stripBitrateBox) {
          try { patchedMoov = asBufferView(stripBitrateBox(patchedMoov)); } catch {}
        }
        if (tags && tagMp4) {
          patchedMoov = asBufferView(tagMp4(patchedMoov, tags));
        }
        if (validateDefragged) {
          const checkBuf = Buffer.concat([makeFakeMdatHeader(8), patchedMoov]);
          const problem = validateDefragged(checkBuf);
          if (problem) {
            throw new Error(`解碎片产物结构异常（${problem}），拒绝交付损坏文件`);
          }
        }
        await pipeFileRangeToStream(tmpDefrag, 0, moovBox.pos, ws);
        await new Promise((resolve, reject) => {
          ws.once('error', reject);
          if (ws.write(patchedMoov)) {
            ws.removeListener('error', reject);
            resolve();
          } else {
            ws.once('drain', () => {
              ws.removeListener('error', reject);
              resolve();
            });
          }
        });
        await pipeFileRangeToStream(tmpDefrag, moovBox.pos + moovBox.size, fileSize, ws);
      } else {
        throw new Error(`MP4 moov 前缀异常过大 (${mdatBox.pos} bytes)，拒绝整文件读入内存`);
      }

      await new Promise((resolve, reject) => {
        ws.once('error', reject);
        ws.once('finish', resolve);
        ws.end();
      });
    } catch (writeErr) {
      ws.destroy();
      try { await fs.promises.unlink(outPath); } catch {}
      throw writeErr;
    }

    const finalStat = await fs.promises.stat(outPath);
    return { filePath: outPath, size: finalStat.size };
  } catch (err) {
    console.error('[Cloud-Transfer] 流式解碎片与标签注入失败:', err.message);
    if (err.message && err.message.startsWith('解碎片产物结构异常')) throw err;
    throw new Error(`音频容器解碎片失败: ${err.message}`);
  } finally {
    if (tmpWorkDir) {
      try { await fs.promises.rm(tmpWorkDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {}
    }
  }
}

/**
 * 异步原子排他分配唯一文件名（使用 `O_CREAT | O_EXCL` 即 `'wx'`）：
 * 既杜绝并发同名覆盖 (TOCTOU)，又彻底消除 `fs.writeFileSync` 对主线程事件循环的阻塞。
 *
 * 调用方在占位成功后向 `filePath` 写入数据；若写入失败必须 `unlink(filePath)` 避免残留空文件。
 */
export async function allocateExclusivePath(dir, baseName, trackPrefix = '') {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);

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
      const fh = await fs.promises.open(full, 'wx');
      await fh.close();
      return { filePath: full, fileName: cand.name, prefix: cand.prefix, collisionSeq: seq - 1 };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`无法为 ${baseName} 分配唯一文件名（同名过多）`);
}

/**
 * 异步排他写入小文本/缓冲文件（用于歌词等小文件，杜绝同步写盘阻塞）。
 */
export async function writeTextExclusiveAsync(dir, baseName, content, trackPrefix = '') {
  const ext = path.extname(baseName);
  const stem = baseName.slice(0, baseName.length - ext.length);
  const extraPrefix = (trackPrefix && !stem.startsWith(trackPrefix)) ? trackPrefix : '';

  const candidates = function* () {
    yield baseName;
    for (let n = 2; n <= 999; n++) yield `${extraPrefix}${stem} (${n})${ext}`;
  };

  for (const cand of candidates()) {
    const full = path.join(dir, cand);
    let fh = null;
    try {
      fh = await fs.promises.open(full, 'wx');
      await fh.writeFile(content, 'utf8');
      return { filePath: full, fileName: cand };
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    } finally {
      if (fh) {
        try { await fh.close(); } catch {}
      }
    }
  }
  throw new Error(`无法为文本文件 ${baseName} 分配唯一名称（同名过多）`);
}
