/**
 * tests/test_cloud_streaming.mjs
 *
 * am-cloud 四项流式与内存/磁盘优化的端到端回归测试：
 * 1. ByteBoundedLruCache 字节上限 + 单图上限 + TTL 淘汰
 * 2. allocateExclusivePath / writeTextExclusiveAsync 并发原子防覆盖
 * 3. 纯流式 ZIP_STORED（UTF-8 0x0800 标识 + Python zipfile.testzip 跨语言校验 + 精确 Content-Length multipart 直传与重试）
 * 4. 真实 ffmpeg fMP4（ALAC + E-AC-3 Atmos dec3 JOC）流式解碎片与只读头部 moov 三合一修补对拍
 * 5. 大音频文件下旧全量 Buffer 链 vs 新流式链的内存增量对比验证
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

process.env.AM_CLOUD_NO_LISTEN = '1';

const {
  server,
  createServiceError,
  getGofileServer,
  markGofileServerFailed,
  _resetGofileServerState,
  assertDecryptedAudioPlayable,
  DISK_GUARD_OWN_PREFIXES,
  isDiskGuardCleanable,
  isCleanableTmpEntry,
  tagMp4,
  defragMp4Buffer,
  defragAndTagMp4File,
  restoreAtmosDec3,
  extractDec3Box,
  validateDefragged,
  stripBitrateBox,
  packZipFolder,
  uploadFileToGofile,
  uploadZipStreamToGofile,
  fetchCencFmp4
} = await import('../cloud-service.mjs');

const {
  ByteBoundedLruCache,
  downloadUrlToFileWithDec3,
  allocateExclusivePath,
  writeTextExclusiveAsync,
  scanTopLevelMp4Boxes
} = await import('../utils/mp4Stream.mjs');

const { planStoredZip, postMultipartZipStream, postMultipartFileStream } = await import('../utils/streamZip.mjs');

const execFileAsync = promisify(execFile);

// 极简有效 1x1 PNG 封面（通过 PNG 魔数与 ffprobe 识别）
const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de' +
  '0000000c49444154789c63606060000000040001f61738550000000049454e44ae426082',
  'hex'
);

async function makeTempDir(prefix) {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), prefix));
}

async function testByteBoundedLruCache() {
  console.log('1. 验证 ByteBoundedLruCache 条数/字节双上限与单图拦截...');
  const cache = new ByteBoundedLruCache({
    maxItems: 5,
    maxBytes: 10 * 1024,
    maxEntryBytes: 6 * 1024,
    ttlMs: 1000
  });

  const b4kA = Buffer.alloc(4 * 1024, 0x11);
  const b4kB = Buffer.alloc(4 * 1024, 0x22);
  const b4kC = Buffer.alloc(4 * 1024, 0x33);
  const b7kHuge = Buffer.alloc(7 * 1024, 0x44);

  assert.equal(cache.set('a', b4kA, 100), true);
  assert.equal(cache.set('b', b4kB, 100), true);
  assert.equal(cache.stats().bytes, 8 * 1024);

  // 触达 a 刷新热度，放入 c 时应淘汰 b 而保留 a
  assert.ok(cache.get('a', 110));
  assert.equal(cache.set('c', b4kC, 120), true);
  assert.equal(cache.get('b', 130), null);
  assert.ok(cache.get('a', 130));
  assert.ok(cache.get('c', 130));
  assert.equal(cache.stats().bytes, 8 * 1024);

  // 单张超过 maxEntryBytes（7KB > 6KB）：拒绝入缓存，不驱逐现有热点
  assert.equal(cache.set('huge', b7kHuge, 140), false);
  assert.equal(cache.get('huge', 150), null);
  assert.equal(cache.stats().items, 2);
  assert.equal(cache.stats().bytes, 8 * 1024);

  // TTL 过期清理归零
  const pruned = cache.pruneExpired(2000);
  assert.equal(pruned, 2);
  assert.equal(cache.stats().items, 0);
  assert.equal(cache.stats().bytes, 0);
  console.log('✔ ByteBoundedLruCache 双上限淘汰通过');
}

async function testExclusiveAsyncAllocation() {
  console.log('2. 验证 allocateExclusivePath / writeTextExclusiveAsync 20 路并发原子防覆盖...');
  const dir = await makeTempDir('am_excl_');
  try {
    const tasks = Array.from({ length: 20 }, (_, i) =>
      allocateExclusivePath(dir, 'YOASOBI - 夜に駆ける.m4a', '01. ').then(async (alloc) => {
        await fs.promises.writeFile(alloc.filePath, `payload-${i}`);
        return alloc;
      })
    );
    const results = await Promise.all(tasks);
    const names = new Set(results.map((r) => r.fileName));
    assert.equal(names.size, 20, '20 路并发不得产生任何重名覆盖');

    const lrcTasks = Array.from({ length: 10 }, (_, i) =>
      writeTextExclusiveAsync(dir, 'YOASOBI - 夜に駆ける.lrc', `lyric-${i}`, '01. ')
    );
    const lrcResults = await Promise.all(lrcTasks);
    assert.equal(new Set(lrcResults.map((r) => r.fileName)).size, 10);
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ 并发排他落盘零覆盖通过');
}

function parseMultipartSingleFile(rawBody, contentType) {
  const m = /boundary=([^;\s]+)/i.exec(contentType || '');
  assert.ok(m, `缺少 multipart boundary: ${contentType}`);
  const boundary = m[1];
  const delim = Buffer.from(`--${boundary}`);
  const parts = [];
  let pos = rawBody.indexOf(delim);
  while (pos !== -1) {
    pos += delim.length;
    if (rawBody.subarray(pos, pos + 2).toString() === '--') break;
    if (rawBody.subarray(pos, pos + 2).toString() === '\r\n') pos += 2;
    const next = rawBody.indexOf(delim, pos);
    if (next === -1) break;
    const part = rawBody.subarray(pos, next - 2); // 去掉尾部 \r\n
    const sep = part.indexOf(Buffer.from('\r\n\r\n'));
    assert.ok(sep !== -1, 'multipart 段缺少 header/body 分隔');
    const hdr = part.subarray(0, sep).toString('utf8');
    const body = part.subarray(sep + 4);
    parts.push({ hdr, body });
    pos = next;
  }
  return parts;
}

async function verifyZipWithPython(zipPath, expectedMap) {
  const pyCode = [
    'import json, sys, zipfile',
    'zp = sys.argv[1]',
    'out = {}',
    'with zipfile.ZipFile(zp, "r") as zf:',
    '    bad = zf.testzip()',
    '    assert bad is None, f"CRC mismatch on {bad}"',
    '    for info in zf.infolist():',
    '        assert (info.flag_bits & 0x800) != 0, f"missing UTF-8 bit11 on {info.filename}"',
    '        assert info.compress_type == zipfile.ZIP_STORED',
    '        out[info.filename] = len(zf.read(info.filename))',
    'print(json.dumps(out, ensure_ascii=True))'
  ].join('\n');
  const pyBin = process.platform === 'win32' ? 'python' : 'python3';
  // Force UTF-8 stdout so non-ASCII entry names survive Windows consoles (GBK/cp936).
  const { stdout } = await execFileAsync(pyBin, ['-c', pyCode, zipPath], {
    timeout: 20000,
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  });
  const parsed = JSON.parse(stdout.trim());
  for (const [k, v] of Object.entries(expectedMap)) {
    assert.equal(parsed[k], v, `ZIP 内条目 ${k} 大小不匹配`);
  }
}

async function testStreamingZipAndMultipartUpload() {
  console.log('3. 验证纯流式 ZIP_STORED（中/日/韩 UTF-8 + Python zipfile CRC 校验 + 精确 Content-Length 直传与重试）...');
  const dir = await makeTempDir('am_zip_');
  const outZip = path.join(dir, 'local_test.zip');
  const receivedZip = path.join(dir, 'uploaded_received.zip');

  const srcDir = path.join(dir, 'src');
  await fs.promises.mkdir(srcDir, { recursive: true });
  const f1Name = '01. YOASOBI - 夜に駆ける.m4a';
  const f2Name = '01. YOASOBI - 夜に駆ける.lrc';
  const f3Name = '02. 周杰伦 - 晴天 (Hi-Res).m4a';
  const b1 = crypto.randomBytes(3 * 1024 * 1024 + 137);
  const b2 = Buffer.from('[00:01.00] 沈むように溶けてゆくように\n[00:05.00] 像是要沉溺般融化\n', 'utf8');
  const b3 = crypto.randomBytes(2 * 1024 * 1024 + 519);
  await fs.promises.writeFile(path.join(srcDir, f1Name), b1);
  await fs.promises.writeFile(path.join(srcDir, f2Name), b2);
  await fs.promises.writeFile(path.join(srcDir, f3Name), b3);

  try {
    // 3a. 本地流式落盘（供 noUpload/TG 模式替代 python3 zip_pack.py）
    await packZipFolder(srcDir, outZip, [f1Name, f2Name, f3Name]);
    await verifyZipWithPython(outZip, {
      [f1Name]: b1.length,
      [f2Name]: b2.length,
      [f3Name]: b3.length
    });

    // 3b. 零落盘流式直传 Gofile Mock Server（首试返回 502 触发重试，二试成功）
    let attempts = 0;
    let capturedContentLength = 0;
    let capturedBytes = 0;
    let capturedParts = null;

    const srv = http.createServer((req, res) => {
      attempts++;
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (attempts === 1) {
          res.writeHead(502, { 'Content-Type': 'text/plain' });
          res.end('Bad Gateway');
          return;
        }
        assert.ok(req.headers['content-length'], '流式 multipart 上传必须携带精确 Content-Length');
        assert.notEqual(req.headers['transfer-encoding'], 'chunked', '不应回退到 chunked 编码');
        capturedContentLength = Number(req.headers['content-length']);
        capturedBytes = body.length;
        capturedParts = parseMultipartSingleFile(body, req.headers['content-type']);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          status: 'ok',
          data: {
            downloadPage: 'https://gofile.io/d/mockStream01',
            parentFolder: 'folder-abc',
            guestToken: 'tok-xyz',
            fileId: 'file-001'
          }
        }));
      });
    });

    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const { port } = srv.address();
    try {
      const plan = await planStoredZip(srcDir, [f1Name, f2Name, f3Name]);
      const up = await uploadZipStreamToGofile(
        srcDir,
        [f1Name, f2Name, f3Name],
        '测试专辑 [Lossless].zip',
        {
          folderId: 'folder-abc',
          token: 'tok-xyz',
          endpointOverride: `http://127.0.0.1:${port}/contents/uploadfile`
        }
      );

      assert.equal(attempts, 2, '首次 502 后应自动重试并成功');
      assert.equal(capturedBytes, capturedContentLength, '实际发送字节必须严格等于 Content-Length');
      assert.equal(up.downloadPage, 'https://gofile.io/d/mockStream01');
      assert.equal(up.zipSize, plan.totalSize);
      assert.equal(up.fileCount, 3);

      const filePart = capturedParts.find((p) => p.hdr.includes('name="file"'));
      const folderPart = capturedParts.find((p) => p.hdr.includes('name="folderId"'));
      const tokenPart = capturedParts.find((p) => p.hdr.includes('name="token"'));
      assert.ok(filePart && folderPart && tokenPart);
      assert.equal(folderPart.body.toString('utf8'), 'folder-abc');
      assert.equal(tokenPart.body.toString('utf8'), 'tok-xyz');
      assert.equal(filePart.body.length, plan.totalSize);

      // 把 mock 服务端收到的流式 ZIP 落盘，用 Python zipfile 验证逐字节和 CRC 无损
      await fs.promises.writeFile(receivedZip, filePart.body);
      await verifyZipWithPython(receivedZip, {
        [f1Name]: b1.length,
        [f2Name]: b2.length,
        [f3Name]: b3.length
      });

      // 与本地 packZipFolder 产出逐字节对比一致
      const localZipBuf = await fs.promises.readFile(outZip);
      assert.equal(Buffer.compare(localZipBuf, filePart.body), 0, '流式直传与本地落盘 ZIP 必须逐字节一致');
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ 纯流式 ZIP_STORED + 精确 Content-Length 直传 + Python CRC 交叉校验全通过');
}

async function testMultipartResponseCap() {
  console.log('3b. 验证 multipart 上传响应体大小上限，防止异常服务端刷爆内存...');
  const dir = await makeTempDir('am_respcap_');
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.alloc(3 * 1024 * 1024, 0x20)); // 3 MiB > 2 MiB 上限
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    await fs.promises.writeFile(path.join(dir, 'a.bin'), Buffer.alloc(1024, 0x41));
    const plan = await planStoredZip(dir, ['a.bin']);
    let err = null;
    try {
      await postMultipartZipStream(`http://127.0.0.1:${srv.address().port}/upload`, plan, {
        fileName: 'a.zip',
        timeoutMs: 5000
      });
    } catch (e) {
      err = e;
    }
    assert.ok(err && /响应体过大/.test(err.message), '超过 maxResponseBytes 的响应必须被拒绝');
  } finally {
    await new Promise((r) => srv.close(r));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ multipart 响应体上限保护通过');
}

async function testSingleFileStreamingUploadAndRetry() {
  console.log('3d. 验证 uploadFileToGofile 单文件流式上传（精确 Content-Length + 502 自动重试 + 逐字节校验）...');
  const dir = await makeTempDir('am_single_up_');
  const filePath = path.join(dir, 'sample_mv_1080p.mp4');
  const payload = crypto.randomBytes(8 * 1024 * 1024 + 321);
  await fs.promises.writeFile(filePath, payload);

  let attempts = 0;
  let capturedContentLength = 0;
  let capturedBytes = 0;
  let capturedParts = null;

  const srv = http.createServer((req, res) => {
    attempts++;
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (attempts === 1) {
        res.writeHead(502, { 'Content-Type': 'text/plain' });
        res.end('Bad Gateway');
        return;
      }
      assert.ok(req.headers['content-length'], '单文件流式上传必须携带精确 Content-Length');
      assert.notEqual(req.headers['transfer-encoding'], 'chunked', '单文件流式上传不应使用 chunked');
      capturedContentLength = Number(req.headers['content-length']);
      capturedBytes = body.length;
      capturedParts = parseMultipartSingleFile(body, req.headers['content-type']);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        data: {
          downloadPage: 'https://gofile.io/d/mockSingle01',
          parentFolder: 'folder-mv-1',
          guestToken: 'tok-mv-1',
          fileId: 'file-mv-001'
        }
      }));
    });
  });

  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  try {
    const up = await uploadFileToGofile(filePath, '测试 MV [1080p].mp4', {
      folderId: 'folder-mv-1',
      token: 'tok-mv-1',
      mimeType: 'video/mp4',
      endpointOverride: `http://127.0.0.1:${srv.address().port}/contents/uploadfile`
    });
    assert.equal(attempts, 2, '首次 502 后应自动重试一次并成功');
    assert.equal(capturedBytes, capturedContentLength, '发送总字节数必须严格等于 Content-Length');
    assert.equal(up.downloadPage, 'https://gofile.io/d/mockSingle01');
    const filePart = capturedParts.find((p) => p.hdr.includes('name="file"'));
    const folderPart = capturedParts.find((p) => p.hdr.includes('name="folderId"'));
    const tokenPart = capturedParts.find((p) => p.hdr.includes('name="token"'));
    assert.ok(filePart && folderPart && tokenPart);
    assert.equal(folderPart.body.toString('utf8'), 'folder-mv-1');
    assert.equal(tokenPart.body.toString('utf8'), 'tok-mv-1');
    assert.equal(Buffer.compare(filePart.body, payload), 0, '单文件流式上传收到的字节必须与原文件完全一致');
  } finally {
    await new Promise((r) => srv.close(r));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ uploadFileToGofile 单文件流式上传与重试校验通过');
}

async function testSingleFileEarly413AndResponseCap() {
  console.log('3e. 验证 postMultipartFileStream 早回 413 干净清理与响应体上限保护...');
  const dir = await makeTempDir('am_single_guard_');
  const filePath = path.join(dir, 'large_dummy.bin');
  await fs.promises.writeFile(filePath, Buffer.alloc(4 * 1024 * 1024, 0x37));

  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);

  // 1) 早回 413 并关闭连接（不读取完整个上传体）
  const srv413 = http.createServer((req, res) => {
    res.writeHead(413, { 'Content-Type': 'application/json', Connection: 'close' });
    res.end(JSON.stringify({ status: 'error-too-large' }));
    req.destroy();
  });
  await new Promise((r) => srv413.listen(0, '127.0.0.1', r));
  try {
    let earlyRes = null;
    let earlyErr = null;
    try {
      earlyRes = await postMultipartFileStream(`http://127.0.0.1:${srv413.address().port}/upload`, filePath, {
        fileName: 'large_dummy.bin',
        timeoutMs: 5000
      });
    } catch (e) {
      earlyErr = e;
    }
    if (earlyRes) {
      assert.equal(earlyRes.status, 413);
      assert.equal(earlyRes.ok, false);
    } else {
      assert.ok(earlyErr, '早回 413 应干净返回 413 或抛出连接中止错误');
    }
  } finally {
    await new Promise((r) => srv413.close(r));
  }

  // 2) 响应体超出 maxResponseBytes（3 MiB > 2 MiB）
  const srvCap = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(Buffer.alloc(3 * 1024 * 1024, 0x20));
    });
  });
  await new Promise((r) => srvCap.listen(0, '127.0.0.1', r));
  try {
    let capErr = null;
    try {
      await postMultipartFileStream(`http://127.0.0.1:${srvCap.address().port}/upload`, filePath, {
        fileName: 'large_dummy.bin',
        timeoutMs: 5000
      });
    } catch (e) {
      capErr = e;
    }
    assert.ok(capErr && /响应体过大/.test(capErr.message), '超过 maxResponseBytes 的响应必须被拒绝');
  } finally {
    await new Promise((r) => srvCap.close(r));
    process.off('unhandledRejection', onUnhandled);
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  assert.equal(unhandled.length, 0, '不得产生任何 unhandledRejection');
  console.log('✔ postMultipartFileStream 早回 413 清理与响应上限保护通过');
}

async function testCencFmp4StreamingRange() {
  console.log('3c. 验证 CENC fMP4 分片流式读取：CDN 忽略 Range 返回无限 200 流时仍按窗口截取并及时取消...');
  const initBody = Buffer.from(Array.from({ length: 64 }, (_, i) => (i + 1) & 0xff));
  const mediaFirstChunk = Buffer.from(Array.from({ length: 1024 }, (_, i) => (i * 7 + 3) & 0xff));
  let mediaResClosed = false;
  const srv = http.createServer((req, res) => {
    if (req.url === '/pl.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXT-X-VERSION:7',
        '#EXT-X-MAP:URI="init.mp4",BYTERANGE="16@0"',
        '#EXT-X-BYTERANGE:32@8',
        'media.mp4',
        '#EXT-X-ENDLIST'
      ].join('\n'));
      return;
    }
    if (req.url === '/init.mp4') {
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Length': '16',
        'Content-Range': 'bytes 0-15/64'
      });
      res.end(initBody.subarray(0, 16));
      return;
    }
    if (req.url === '/media.mp4') {
      // 故意忽略 Range：返回 200，并持续写入；客户端拿够 [8, 40) 后应 cancel 读取，避免无限下载/整文件进内存。
      res.writeHead(200, { 'Content-Type': 'video/mp4' });
      res.on('close', () => { mediaResClosed = true; });
      res.write(mediaFirstChunk);
      const timer = setInterval(() => {
        if (res.destroyed || res.writableEnded) {
          clearInterval(timer);
          return;
        }
        res.write(Buffer.alloc(64 * 1024, 0x5a));
      }, 10);
      res.on('close', () => clearInterval(timer));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const dir = await makeTempDir('am_cenc_');
  try {
    const out = path.join(dir, 'enc.mp4');
    const started = Date.now();
    const segCount = await fetchCencFmp4(`http://127.0.0.1:${srv.address().port}/pl.m3u8`, out);
    const elapsed = Date.now() - started;
    assert.equal(segCount, 1);
    assert.ok(elapsed < 3000, `Range 被忽略时必须在拿够窗口后及时取消 (${elapsed}ms)`);
    const got = await fs.promises.readFile(out);
    const expected = Buffer.concat([initBody.subarray(0, 16), mediaFirstChunk.subarray(8, 40)]);
    assert.equal(Buffer.compare(got, expected), 0, '输出的 init + 分片窗口字节必须精确一致');
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(mediaResClosed, true, '客户端应在拿够字节后关闭媒体响应流');
  } finally {
    await new Promise((r) => srv.close(r));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ CENC fMP4 流式 Range 截取 + 早取消通过');
}

async function generateFmp4Sample(outPath, codec, durationSec) {
  const args = [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `sine=frequency=440:sample_rate=48000:duration=${durationSec}`,
    '-c:a', codec
  ];
  if (codec === 'eac3') {
    args.push('-ac', '6', '-b:a', '768k');
    args.push('-movflags', 'frag_keyframe+delay_moov+default_base_moof', '-f', 'mp4', outPath);
  } else {
    args.push('-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', outPath);
  }
  await execFileAsync('ffmpeg', args, { timeout: 60000 });
}

async function probeMp4(filePath) {
  const { stdout } = await execFileAsync(
    'ffprobe',
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { timeout: 20000 }
  );
  return JSON.parse(stdout);
}

async function decodeCheckMp4(filePath) {
  await execFileAsync('ffmpeg', ['-v', 'error', '-xerror', '-i', filePath, '-f', 'null', '-'], { timeout: 60000 });
}

async function testStreamingMp4AgainstLegacyAndAtmos() {
  console.log('4. 验证真实 ffmpeg ALAC & E-AC-3 Atmos 流式解碎片 + 只读头部 moov 三合一修补对拍...');
  const dir = await makeTempDir('am_mp4_');
  try {
    const alacIn = path.join(dir, 'alac_fmp4.m4a');
    const eac3In = path.join(dir, 'eac3_fmp4.m4a');
    await generateFmp4Sample(alacIn, 'alac', 3);
    await generateFmp4Sample(eac3In, 'eac3', 3);

    // 4a. ALAC：通过本地 HTTP 流下载 -> defragAndTagMp4File，并与旧 defragMp4Buffer 对拍
    const tags = {
      title: '夜に駆ける',
      artist: 'YOASOBI',
      album: 'THE BOOK',
      albumArtist: 'YOASOBI',
      date: '2021-01-06',
      genre: 'J-Pop',
      composer: 'Ayase',
      copyright: '℗ 2021 YOASOBI',
      lyrics: '[00:01.00] 沈むように溶けてゆくように',
      trackNumber: 3,
      totalTracks: 9,
      discNumber: 1,
      totalDiscs: 1,
      cover: TINY_PNG
    };

    const fileSrv = http.createServer((req, res) => {
      const target = req.url === '/alac' ? alacIn : eac3In;
      res.writeHead(200, { 'Content-Type': 'audio/mp4' });
      fs.createReadStream(target).pipe(res);
    });
    await new Promise((r) => fileSrv.listen(0, '127.0.0.1', r));
    const { port } = fileSrv.address();

    try {
      const dlIn = path.join(dir, 'dl_alac.m4a');
      const streamOut = path.join(dir, 'stream_alac_out.m4a');
      const dl = await downloadUrlToFileWithDec3(`http://127.0.0.1:${port}/alac`, dlIn, { extractDec3Box });
      assert.ok(dl.size > 10000);

      await defragAndTagMp4File(dl.filePath, streamOut, {
        srcDec3: dl.srcDec3,
        tags,
        restoreAtmosDec3,
        stripBitrateBox,
        tagMp4,
        validateDefragged,
        tmpDir: dir,
        unlinkInputAfterFfmpeg: true
      });
      assert.equal(fs.existsSync(dlIn), false, 'ffmpeg 完成后临时输入文件应已自动清理');

      // 校验顶层结构、全曲解码、元数据和封面
      const { boxes } = await scanTopLevelMp4Boxes(streamOut);
      const kinds = boxes.map((b) => b.kind);
      assert.ok(kinds.includes('moov') && kinds.includes('mdat') && !kinds.includes('moof'));
      assert.ok(kinds.indexOf('moov') < kinds.indexOf('mdat'), '必须保持 faststart（moov 在 mdat 前）');

      const outBytes = await fs.promises.readFile(streamOut);
      assert.equal(validateDefragged(outBytes), null, 'validateDefragged 必须返回 null');
      assert.equal(stripBitrateBox(outBytes), outBytes, '产物中不得残留 btrt box');

      await decodeCheckMp4(streamOut);
      const info = await probeMp4(streamOut);
      const fmtTags = info.format?.tags || {};
      assert.equal(fmtTags.title, '夜に駆ける');
      assert.equal(fmtTags.artist, 'YOASOBI');
      assert.equal(fmtTags.album, 'THE BOOK');
      assert.equal(fmtTags.album_artist, 'YOASOBI');
      assert.equal(fmtTags.genre, 'J-Pop');
      assert.equal(fmtTags.composer, 'Ayase');
      assert.ok(String(fmtTags.lyrics || fmtTags['lyrics-eng'] || '').includes('沈むように'));
      assert.equal(fmtTags.track, '3/9');
      assert.equal(fmtTags.disc, '1/1');
      assert.ok(
        info.streams.some((s) => s.disposition?.attached_pic === 1),
        '必须保留可被播放器识别的 attached_pic 封面流'
      );

      // 4b. E-AC-3 Atmos：模拟原始流携带 JOC 尾 (0x01 0x10)，校验 ffmpeg 丢掉后被精准补回且 0 报错解码
      const rawEac3 = await fs.promises.readFile(eac3In);
      const baseDec3 = extractDec3Box(rawEac3);
      assert.ok(baseDec3 && baseDec3.length >= 4, 'ffmpeg 生成的 E-AC-3 必须含 dec3');
      const atmosDec3 = Buffer.concat([baseDec3, Buffer.from([0x01, 0x10])]);
      const eac3Out = path.join(dir, 'stream_atmos_out.m4a');

      await defragAndTagMp4File(eac3In, eac3Out, {
        srcDec3: atmosDec3,
        tags,
        restoreAtmosDec3,
        stripBitrateBox,
        tagMp4,
        validateDefragged,
        tmpDir: dir
      });

      await decodeCheckMp4(eac3Out);
      const atmosBytes = await fs.promises.readFile(eac3Out);
      assert.equal(validateDefragged(atmosBytes), null);
      assert.equal(stripBitrateBox(atmosBytes), atmosBytes, 'Atmos 产物中不得残留 btrt');
      const finalDec3 = extractDec3Box(atmosBytes);
      assert.ok(finalDec3 && finalDec3.subarray(-2).equals(Buffer.from([0x01, 0x10])), '必须精准保留 Atmos dec3 JOC 尾字节 0x01 0x10');

      // 4c. 内存对比：生成 ~30+ MiB 真实高码率白噪声 ALAC fMP4，分别跑新流式链与旧内存链，核验新链内存增量极小
      const bigIn = path.join(dir, 'big_alac.m4a');
      await execFileAsync(
        'ffmpeg',
        [
          '-y', '-v', 'error',
          '-f', 'lavfi', '-i', 'anoisesrc=color=pink:sample_rate=48000:duration=90',
          '-ac', '2', '-c:a', 'alac',
          '-movflags', 'frag_keyframe+empty_moov+default_base_moof',
          '-f', 'mp4', bigIn
        ],
        { timeout: 60000 }
      );
      const bigStat = await fs.promises.stat(bigIn);
      const bigSizeMB = (bigStat.size / (1024 * 1024)).toFixed(1);

      const bigOut = path.join(dir, 'big_stream_out.m4a');
      if (global.gc) global.gc();
      const beforeStream = process.memoryUsage();
      await defragAndTagMp4File(bigIn, bigOut, {
        tags,
        restoreAtmosDec3,
        stripBitrateBox,
        tagMp4,
        validateDefragged,
        tmpDir: dir
      });
      const afterStream = process.memoryUsage();
      await decodeCheckMp4(bigOut);

      // 旧路径对照（全量读入 + tagMp4 + defragMp4Buffer）
      if (global.gc) global.gc();
      const beforeLegacy = process.memoryUsage();
      const rawBig = await fs.promises.readFile(bigIn);
      const taggedBig = tagMp4(rawBig, tags);
      const legacyOut = await defragMp4Buffer(taggedBig, rawBig);
      const afterLegacy = process.memoryUsage();
      assert.ok(legacyOut.length > 0);

      const streamDeltaAB = ((afterStream.arrayBuffers - beforeStream.arrayBuffers) / (1024 * 1024)).toFixed(1);
      const legacyDeltaAB = ((afterLegacy.arrayBuffers - beforeLegacy.arrayBuffers) / (1024 * 1024)).toFixed(1);
      console.log(
        `✔ ALAC/Atmos 对拍全通过 | 大音频(${bigSizeMB}MiB) arrayBuffers 增量: 新流式=${streamDeltaAB}MiB vs 旧全量=${legacyDeltaAB}MiB`
      );
      assert.ok(
        afterStream.arrayBuffers - beforeStream.arrayBuffers < 15 * 1024 * 1024,
        `流式链路对 ${bigSizeMB}MiB 音频的 Buffer 增量应远小于 15MiB，实际 ${streamDeltaAB}MiB`
      );
    } finally {
      await new Promise((r) => fileSrv.close(r));
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

async function testDiskGuardAndCleanableTmpPrefixes() {
  console.log('5. 验证 DISK_GUARD_OWN_PREFIXES / isDiskGuardCleanable / isCleanableTmpEntry 覆盖全部临时前缀...');
  const requiredPrefixes = [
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
  const now = Date.now();
  for (const p of requiredPrefixes) {
    assert.ok(DISK_GUARD_OWN_PREFIXES.includes(p), `DISK_GUARD_OWN_PREFIXES 缺少 ${p}`);
    assert.equal(isDiskGuardCleanable(`${p}sample123`, now, now), true, `isDiskGuardCleanable 必须命中 ${p}`);
    assert.equal(isCleanableTmpEntry(`${p}sample123`), true, `isCleanableTmpEntry 必须命中 ${p}`);
  }
  assert.equal(isDiskGuardCleanable('unrelated_dir_123', 0, now), false, '不得误删未知前缀');
  assert.equal(isDiskGuardCleanable('fresh_upload.zip', now - 1000, now), false, '不得误删 30 分钟内的新鲜 zip');
  assert.equal(isDiskGuardCleanable('stale_upload.zip', now - 40 * 60 * 1000, now), true, '超过 30 分钟的旧 zip 应允许清理');
  assert.equal(server.requestTimeout, 1900000, 'server.requestTimeout 必须对齐大文件上传上限 1900000ms');
  console.log('✔ 磁盘守卫前缀覆盖与 requestTimeout 校验通过');
}

async function testGofileBlacklistRotationAndAbortSignal() {
  console.log('6. 验证 Gofile 节点黑名单跳过/轮换 + postMultipartFileStream 外部 signal 中止...');
  const srv = http.createServer((req, res) => {
    if (req.url === '/servers') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        data: { servers: [{ name: 'store-bad' }, { name: 'store-a' }, { name: 'store-b' }] }
      }));
      return;
    }
    if (req.url === '/slow-upload') {
      // 故意不读取/不响应，等待客户端 signal 主动中止
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const origApi = process.env.GOFILE_SERVERS_API;
  const dir = await makeTempDir('am_gf_abort_');
  try {
    process.env.GOFILE_SERVERS_API = `http://127.0.0.1:${srv.address().port}/servers`;
    _resetGofileServerState();
    markGofileServerFailed('store-bad');
    const p1 = await getGofileServer();
    const p2 = await getGofileServer();
    const p3 = await getGofileServer();
    assert.notEqual(p1, 'store-bad');
    assert.notEqual(p2, 'store-bad');
    assert.notEqual(p3, 'store-bad');
    assert.notEqual(p1, p2, '健康节点列表应在多节点间轮换');

    // 验证 postMultipartFileStream 支持外部 signal 中止
    const bigFile = path.join(dir, 'abort_me.bin');
    await fs.promises.writeFile(bigFile, Buffer.alloc(1024 * 1024, 0x2a));
    const ac = new AbortController();
    setTimeout(() => ac.abort(new Error('user aborted upload')), 50).unref?.();
    await assert.rejects(
      () => postMultipartFileStream(`http://127.0.0.1:${srv.address().port}/slow-upload`, bigFile, {
        fileName: 'abort_me.bin',
        timeoutMs: 15000,
        signal: ac.signal
      }),
      (err) => err && (err.name === 'AbortError' || /user aborted upload/i.test(err.message))
    );
  } finally {
    if (origApi === undefined) delete process.env.GOFILE_SERVERS_API;
    else process.env.GOFILE_SERVERS_API = origApi;
    _resetGofileServerState();
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(r));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ Gofile 黑名单轮换与流式上传 signal 中止通过');
}

async function testStructuredErrorsAndTransientAudioRetry() {
  console.log('7. 验证统一错误契约 (451/422 MEDIA_TYPE_MV/429/503/504/502) 防误判地区 + 音频断流重试 + 并发校验...');
  const dir = await makeTempDir('am_err_contract_');
  const sampleAudio = path.join(dir, 'ok_sample.m4a');
  await generateFmp4Sample(sampleAudio, 'alac', 3);
  const sampleAudioBuf = await fs.promises.readFile(sampleAudio);

  // 先验证 assertDecryptedAudioPlayable 并发探测与 signal 中止
  const playRes = await assertDecryptedAudioPlayable(sampleAudio, 'unit');
  assert.equal(playRes.mode, 'sampled');
  assert.ok(playRes.sampled.length >= 2);
  const abortedCtl = new AbortController();
  abortedCtl.abort(new Error('abort check'));
  await assert.rejects(
    () => assertDecryptedAudioPlayable(sampleAudio, 'unit', { signal: abortedCtl.signal }),
    (err) => err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')
  );

  // 验证 fetchCencFmp4 对 aec=HD URL 与含 #EXT-X-STREAM-INF 的 master playlist 直接返回 422 MEDIA_TYPE_MV
  await assert.rejects(
    () => fetchCencFmp4('https://mvod.itunes.apple.com/master.m3u8?aec=HD', path.join(dir, 'mv_url.mp4')),
    (err) => err && err.statusCode === 422 && err.errorCode === 'MEDIA_TYPE_MV'
  );

  let transientAttempts = 0;
  let largeMasterWpCalled = false;

  const mockUpstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://127.0.0.1');
    const p = u.pathname;
    const base = `http://127.0.0.1:${mockUpstream.address().port}`;

    // /parse/song/<id> 各类错误码与回退触发
    if (p === '/parse/song/451') {
      res.writeHead(451, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'REGION_UNAVAILABLE', msg: 'not in TR' }));
      return;
    }
    if (p === '/parse/song/429') {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'UPSTREAM_RATE_LIMITED', msg: 'rate limited' }));
      return;
    }
    if (p === '/parse/song/503') {
      res.writeHead(503, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'SESSION_EXPIRED', msg: 'session expired' }));
      return;
    }
    if (p === '/parse/song/504') {
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'UPSTREAM_TIMEOUT', msg: 'timed out' }));
      return;
    }
    if (p === '/parse/song/502') {
      res.writeHead(502, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'UPSTREAM_ERROR', msg: 'upstream bad gateway' }));
      return;
    }
    if (p === '/parse/song/601') {
      // No variants 触发 /webplayback，但 /webplayback 返回 502：绝不能误判成 451 REGION_UNAVAILABLE！
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, msg: 'No variants found in master' }));
      return;
    }
    if (p === '/parse/song/602') {
      // 422 CLASSIC_M4P_ONLY 触发 /webplayback，/webplayback 返回 451 REGION_UNAVAILABLE
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'CLASSIC_M4P_ONLY', msg: 'classic m4p only' }));
      return;
    }
    if (p === '/parse/song/603') {
      // 422 CLASSIC_M4P_ONLY -> /webplayback 返回带 aec=HD 的 MV URL -> 422 MEDIA_TYPE_MV
      res.writeHead(422, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, errorCode: 'CLASSIC_M4P_ONLY', msg: 'classic m4p only' }));
      return;
    }
    if (p === '/parse/song/604') {
      // master m3u8 too large -> /webplayback 返回不含 aec= 但文本含 #EXT-X-STREAM-INF 的视频 master -> 422 MEDIA_TYPE_MV
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 1, msg: 'master m3u8 too large (> 67108864 bytes)' }));
      return;
    }
    if (p === '/parse/song/701') {
      // 正常返回变体，供瞬时断流重试测试使用
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        adamId: '701',
        masterUrl: 'stream/',
        variants: [{ codecs: 'alac', group_id: 'audio-alac-48', file_uri: 'flaky.m4a', sample_rate: 48000, bit_depth: 16 }]
      }));
      return;
    }

    // /webplayback 回退 mock
    if (p === '/webplayback') {
      const id = u.searchParams.get('adamId');
      if (id === '601') {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 1, errorCode: 'UPSTREAM_ERROR', msg: 'wrapper webplayback 502' }));
        return;
      }
      if (id === '602') {
        res.writeHead(451, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 1, errorCode: 'REGION_UNAVAILABLE', msg: 'region unavailable in TR' }));
        return;
      }
      if (id === '603') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { m3u8: `${base}/mv/master.m3u8?aec=HD` } }));
        return;
      }
      if (id === '604') {
        largeMasterWpCalled = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 0, data: { m3u8: `${base}/mv/video_master.m3u8` } }));
        return;
      }
    }

    if (p === '/mv/video_master.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end([
        '#EXTM3U',
        '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2"',
        '1080p.m3u8'
      ].join('\n'));
      return;
    }

    // 音频流首次中途强断 socket 触发 terminated / ECONNRESET，二次返回完整有效 m4a
    if (p === '/stream/flaky.m4a') {
      transientAttempts++;
      if (transientAttempts === 1) {
        res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': String(sampleAudioBuf.length) });
        res.write(sampleAudioBuf.subarray(0, Math.min(4096, sampleAudioBuf.length)));
        setTimeout(() => req.socket?.destroy(), 20).unref?.();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'audio/mp4', 'Content-Length': String(sampleAudioBuf.length) });
      res.end(sampleAudioBuf);
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origHook = process.env.HOOK_BASE;
  const origWrapper = process.env.WRAPPER_BASE;
  const origTmp = process.env.AM_CLOUD_TMPDIR;
  const upBase = `http://127.0.0.1:${mockUpstream.address().port}`;
  const cloudBase = `http://127.0.0.1:${server.address().port}`;
  process.env.HOOK_BASE = upBase;
  process.env.WRAPPER_BASE = upBase;
  process.env.AM_CLOUD_TMPDIR = dir;

  const postTransfer = async (payload) => {
    const r = await fetch(`${cloudBase}/api/cloud-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    const j = await r.json();
    return { status: r.status, body: j };
  };

  try {
    // 451 中英文精确契约
    const r451Zh = await postTransfer({ adamId: '451', noUpload: true, lang: 'zh' });
    assert.equal(r451Zh.status, 451);
    assert.equal(r451Zh.body.errorCode, 'REGION_UNAVAILABLE');
    assert.equal(r451Zh.body.error, '我们当前土耳其区账号没有这个资源（仅在部分其他地区上架）');

    const r451En = await postTransfer({ adamId: '451', noUpload: true, lang: 'en' });
    assert.equal(r451En.status, 451);
    assert.equal(r451En.body.errorCode, 'REGION_UNAVAILABLE');
    assert.equal(r451En.body.error, 'This item is not available in our Turkey storefront account.');

    // 429 / 503 / 504 / 502 透传
    const r429 = await postTransfer({ adamId: '429', noUpload: true, lang: 'zh' });
    assert.equal(r429.status, 429);
    assert.equal(r429.body.errorCode, 'UPSTREAM_RATE_LIMITED');
    assert.equal(r429.body.error, 'Apple 接口触发临时限流，请稍后再试');

    const r503 = await postTransfer({ adamId: '503', noUpload: true, lang: 'zh' });
    assert.equal(r503.status, 503);
    assert.equal(r503.body.errorCode, 'SESSION_EXPIRED');
    assert.equal(r503.body.error, '解析账号会话或订阅异常，请联系站长检查');

    const r504 = await postTransfer({ adamId: '504', noUpload: true, lang: 'zh' });
    assert.equal(r504.status, 504);
    assert.equal(r504.body.errorCode, 'UPSTREAM_TIMEOUT');
    assert.equal(r504.body.error, '请求 Apple 或解析服务超时，请稍后重试');

    const r502 = await postTransfer({ adamId: '502', noUpload: true, lang: 'zh' });
    assert.equal(r502.status, 502);
    assert.equal(r502.body.errorCode, 'UPSTREAM_ERROR');
    assert.ok(!/土耳其区|地区/.test(r502.body.error), '502 上游错误绝不能甩锅给地区');

    // No variants -> webplayback 502 必须保留真实 502，绝不误判 451
    const r601 = await postTransfer({ adamId: '601', noUpload: true, lang: 'zh' });
    assert.equal(r601.status, 502);
    assert.equal(r601.body.errorCode, 'UPSTREAM_ERROR');
    assert.ok(!/土耳其区|地区/.test(r601.body.error), 'No variants 回退 502 绝不能误报地区无资源');

    // 422 CLASSIC_M4P_ONLY -> webplayback 451 保留真实 451
    const r602 = await postTransfer({ adamId: '602', noUpload: true, lang: 'zh' });
    assert.equal(r602.status, 451);
    assert.equal(r602.body.errorCode, 'REGION_UNAVAILABLE');

    // aec=HD URL -> 422 MEDIA_TYPE_MV（中英文）
    const r603Zh = await postTransfer({ adamId: '603', noUpload: true, lang: 'zh' });
    assert.equal(r603Zh.status, 422);
    assert.equal(r603Zh.body.errorCode, 'MEDIA_TYPE_MV');
    assert.equal(r603Zh.body.error, '该条目是 MV 视频（非音频），请使用 MV 页面或 /mv 单独下载');

    const r603En = await postTransfer({ adamId: '603', noUpload: true, lang: 'en' });
    assert.equal(r603En.status, 422);
    assert.equal(r603En.body.errorCode, 'MEDIA_TYPE_MV');
    assert.equal(r603En.body.error, 'This item is a Music Video; download it via the MV page or /mv.');

    // master m3u8 too large -> webplayback 返回 #EXT-X-STREAM-INF -> 422 MEDIA_TYPE_MV
    const r604 = await postTransfer({ adamId: '604', noUpload: true, lang: 'zh' });
    assert.equal(largeMasterWpCalled, true, 'master m3u8 too large 必须触发 webplayback 回退');
    assert.equal(r604.status, 422);
    assert.equal(r604.body.errorCode, 'MEDIA_TYPE_MV');
    assert.ok(!/EXT-X-MAP/.test(r604.body.error), '混入 MV 视频流必须识别为 MEDIA_TYPE_MV，绝不报缺少 EXT-X-MAP');

    // 音频流瞬时断流自动重试 1 次成功
    const r701 = await postTransfer({
      adamId: '701',
      noUpload: true,
      lang: 'zh',
      meta: { title: 'Flaky Track', artist: 'Retry Tester', album: 'Unit' }
    });
    assert.equal(r701.status, 200, `瞬时断流重试后应返回 200，实际: ${JSON.stringify(r701)}`);
    assert.equal(r701.body.status, 'ok');
    assert.equal(transientAttempts, 2, '音频流瞬时断流后必须自动重试 1 次');
    assert.ok(r701.body.data?.audioFilePath && fs.existsSync(r701.body.data.audioFilePath));

    // createServiceError 结构化检查
    const se = createServiceError('dec fail', { statusCode: 500, errorCode: 'DECRYPT_ERROR' });
    assert.equal(se.statusCode, 500);
    assert.equal(se.errorCode, 'DECRYPT_ERROR');
  } finally {
    if (origHook === undefined) delete process.env.HOOK_BASE;
    else process.env.HOOK_BASE = origHook;
    if (origWrapper === undefined) delete process.env.WRAPPER_BASE;
    else process.env.WRAPPER_BASE = origWrapper;
    if (origTmp === undefined) delete process.env.AM_CLOUD_TMPDIR;
    else process.env.AM_CLOUD_TMPDIR = origTmp;
    server.closeAllConnections?.();
    mockUpstream.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await new Promise((r) => mockUpstream.close(r));
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  console.log('✔ 统一错误码契约、防地区误判、MV 混入识别与瞬时断流重试全通过');
}

async function main() {
  console.log('=== am-cloud 流式与低内存优化全量测试 ===\n');
  await testByteBoundedLruCache();
  await testExclusiveAsyncAllocation();
  await testStreamingZipAndMultipartUpload();
  await testMultipartResponseCap();
  await testSingleFileStreamingUploadAndRetry();
  await testSingleFileEarly413AndResponseCap();
  await testCencFmp4StreamingRange();
  await testStreamingMp4AgainstLegacyAndAtmos();
  await testDiskGuardAndCleanableTmpPrefixes();
  await testGofileBlacklistRotationAndAbortSignal();
  await testStructuredErrorsAndTransientAudioRetry();
  console.log('\n🎉 am-cloud 全部流式与内存/磁盘优化测试通过！');
}

main().catch((err) => {
  console.error('❌ 测试失败:', err);
  process.exit(1);
});
