#!/usr/bin/env node
/**
 * MV 服务端解密/封装与云转存离线回归测试
 * 运行：node tests/test_mv_transfer.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  isAllowedAppleMediaUrl,
  parseMvMaster,
  parseMvMedia,
  selectMvTracks,
  buildMvPresets,
  createMediaWasmSession,
  muxMvToMp4
} from '../utils/mvTransfer.mjs';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'am_mv_unit_'));

function cleanup() {
  try { fs.rmSync(TMP_ROOT, { recursive: true, force: true }); } catch {}
}

async function runTests() {
  console.log('=== MV 云转存与解密封装全量单元测试 ===\n');

  // 1. SSRF 白名单防护
  console.log('1. 验证 isAllowedAppleMediaUrl SSRF 白名单...');
  const hookBase = 'http://127.0.0.1:31408';
  assert.equal(isAllowedAppleMediaUrl('https://play.itunes.apple.com/WebObjects/MZPlay.woa/hls/master.m3u8', hookBase), true);
  assert.equal(isAllowedAppleMediaUrl('https://mvod.itunes.apple.com/itunes-assets/video.mp4', hookBase), true);
  assert.equal(isAllowedAppleMediaUrl('https://is1-ssl.mzstatic.com/image/thumb/x.jpg', hookBase), true);
  assert.equal(isAllowedAppleMediaUrl('http://127.0.0.1:31408/mock/video.mp4', hookBase), true);
  for (const bad of [
    'http://127.0.0.1:12341/status',
    'http://169.254.169.254/latest/meta-data/',
    'http://play.itunes.apple.com/insecure.m3u8',
    'https://evil.com/apple.com/video.mp4',
    'https://apple.com@evil.com/video.mp4',
    'file:///etc/passwd',
    'javascript:alert(1)',
    ''
  ]) {
    assert.equal(isAllowedAppleMediaUrl(bad, hookBase), false, `should reject ${bad}`);
  }
  console.log('✔ SSRF 白名单校验通过');

  // 2. Master & Media Playlist 解析 + 档位选择 + 预设生成
  console.log('2. 验证 parseMvMaster / selectMvTracks / buildMvPresets / parseMvMedia...');
  const masterBody = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="Stereo",DEFAULT=YES,CHANNELS="2",URI="audio_aac.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-atmos",NAME="Dolby Atmos",DEFAULT=NO,CHANNELS="16/JOC",URI="audio_atmos.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=18000000,RESOLUTION=3840x2160,CODECS="hvc1.2.4.L150.B0,mp4a.40.2",VIDEO-RANGE=PQ,FRAME-RATE=24.000,AUDIO="audio-aac"',
    'v_2160_hdr.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=14000000,RESOLUTION=3840x2160,CODECS="hvc1.1.6.L150.B0,mp4a.40.2",VIDEO-RANGE=SDR,FRAME-RATE=24.000,AUDIO="audio-aac"',
    'v_2160_sdr.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=6500000,RESOLUTION=1920x1080,CODECS="avc1.640028,mp4a.40.2",VIDEO-RANGE=SDR,FRAME-RATE=24.000,AUDIO="audio-aac"',
    'v_1080.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=3200000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",VIDEO-RANGE=SDR,FRAME-RATE=24.000,AUDIO="audio-aac"',
    'v_720.m3u8'
  ].join('\n');
  const masterUrl = 'https://play.itunes.apple.com/hls/mv/master.m3u8';
  const master = parseMvMaster(masterBody, masterUrl);
  assert.equal(master.videos.length, 4);
  assert.equal(master.audios.length, 2);

  const selBest = selectMvTracks(master, { quality: 'best' });
  assert.equal(selBest.height, 2160);
  assert.equal(selBest.audio.url, 'https://play.itunes.apple.com/hls/mv/audio_aac.m3u8');

  const sel1080 = selectMvTracks(master, { quality: '1080p' });
  assert.equal(sel1080.height, 1080);
  assert.equal(sel1080.video.url, 'https://play.itunes.apple.com/hls/mv/v_1080.m3u8');

  const selSdr = selectMvTracks(master, { quality: '4k', preferSdr: true });
  assert.equal(selSdr.height, 2160);
  assert.equal(selSdr.video.url, 'https://play.itunes.apple.com/hls/mv/v_2160_sdr.m3u8');

  // 回归：Apple webPlayback 每次签发动态 ?accessKey=...（且可能轮换 CDN 域名）时仍能精准匹配新 master 轨道并拒绝非法 URL
  const signedMaster = parseMvMaster(
    masterBody
      .replace('v_1080.m3u8', 'v_1080.m3u8?accessKey=FRESH_SIG_VIDEO')
      .replace('audio_aac.m3u8', 'audio_aac.m3u8?accessKey=FRESH_SIG_AUDIO'),
    'https://mvod.itunes.apple.com/hls/mv/master.m3u8'
  );
  const selRotated = selectMvTracks(signedMaster, {
    videoUrl: 'https://edge-alt.itunes.apple.com/hls/mv/v_1080.m3u8?accessKey=STALE_CLIENT_SIG',
    audioUrl: 'https://mvod.itunes.apple.com/hls/mv/audio_aac.m3u8?accessKey=STALE_AUDIO_SIG'
  });
  assert.equal(selRotated.video.url, 'https://mvod.itunes.apple.com/hls/mv/v_1080.m3u8?accessKey=FRESH_SIG_VIDEO');
  assert.equal(selRotated.audio.url, 'https://mvod.itunes.apple.com/hls/mv/audio_aac.m3u8?accessKey=FRESH_SIG_AUDIO');
  assert.throws(
    () => selectMvTracks(signedMaster, { videoUrl: 'https://mvod.itunes.apple.com/hls/mv/not_in_master.m3u8?accessKey=X' }),
    /Requested videoUrl not found/
  );
  assert.throws(
    () => selectMvTracks(signedMaster, {
      videoUrl: 'https://mvod.itunes.apple.com/hls/mv/v_1080.m3u8?accessKey=OK',
      audioUrl: 'https://mvod.itunes.apple.com/hls/mv/not_in_master_audio.m3u8'
    }),
    /Requested audioUrl not found/
  );

  const presets = buildMvPresets(master);
  assert.ok(presets.length >= 3, `expected >=3 presets, got ${presets.length}`);
  assert.equal(presets[0].height, 2160);

  const mediaBody = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="init.mp4",BYTERANGE="1200@0"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://itunes.apple.com/p123",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;charset=UTF-16;base64,QUFBQQ==",KEYFORMAT="com.microsoft.playready",KEYFORMATVERSIONS="1"',
    '#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,V1Y=",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1"',
    '#EXTINF:4.000,',
    '#EXT-X-BYTERANGE:5000@1200',
    'seg.mp4',
    '#EXTINF:4.000,',
    '#EXT-X-BYTERANGE:6000@6200',
    'seg.mp4',
    '#EXT-X-ENDLIST'
  ].join('\n');
  const media = parseMvMedia(mediaBody, 'https://play.itunes.apple.com/hls/mv/v_1080.m3u8');
  assert.throws(() => parseMvMedia('#EXTM3U\n#EXTINF:4.0,\nseg.mp4', 'https://play.itunes.apple.com/hls/mv/live.m3u8'));
  assert.equal(media.init.range.length, 1200);
  assert.equal(media.segments.length, 2);
  assert.equal(media.segments[0].key, 'data:text/plain;charset=UTF-16;base64,QUFBQQ==');
  assert.equal(media.segments[1].range.offset, 6200);
  console.log('✔ Master/Media 解析、档位选择与预设聚合通过');

  // 3. 真实加载 src/ui/media.wasm 校验实例化与 ABI（file_size BigInt）
  console.log('3. 验证 createMediaWasmSession 真实加载 src/ui/media.wasm...');
  const wasmSess = await createMediaWasmSession();
  assert.equal(typeof wasmSess.challenge, 'function');
  assert.equal(typeof wasmSess.license, 'function');
  assert.equal(typeof wasmSess.initTrack, 'function');
  assert.equal(typeof wasmSess.decryptFragment, 'function');
  console.log('✔ media.wasm 实例化与导出接口正常');

  // 4. 真实 ffmpeg 合成视频 + 音频 + 封面，测试 muxMvToMp4 + ffprobe + 缩略图
  console.log('4. 验证真实 ffmpeg 混流封装 + 封面嵌入 + ffprobe 校验 + 缩略图...');
  const vIn = path.join(TMP_ROOT, 'v.mp4');
  const aIn = path.join(TMP_ROOT, 'a.m4a');
  const coverIn = path.join(TMP_ROOT, 'cover.jpg');
  const outMp4 = path.join(TMP_ROOT, 'final.mp4');
  const outThumb = path.join(TMP_ROOT, 'thumb.jpg');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=640x360:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', vIn]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:a', 'aac', aIn]);
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=400x400:d=1', '-frames:v', '1', coverIn]);

  const muxRes = await muxMvToMp4({
    videoPath: vIn,
    audioPath: aIn,
    coverPath: coverIn,
    outputPath: outMp4,
    meta: { title: '测试 MV', artist: '测试艺人', album: '测试专辑', date: '2026-12-15', genre: 'Pop' },
    makeThumb: true,
    thumbPath: outThumb
  });
  assert.equal(muxRes.width, 640);
  assert.equal(muxRes.height, 360);
  assert.ok(muxRes.duration >= 1.5);
  assert.ok(muxRes.size > 1000);
  assert.ok(fs.existsSync(outThumb) && fs.statSync(outThumb).size > 200);
  execFileSync('ffmpeg', ['-v', 'error', '-i', outMp4, '-f', 'null', '-']);
  console.log(`✔ ffmpeg 混流与校验通过 (${muxRes.width}x${muxRes.height}, ${muxRes.duration.toFixed(1)}s, ${(muxRes.size / 1024).toFixed(1)}KiB)`);

  // 5. 端到端 HTTP 路由测试：POST /api/cloud-transfer-mv & /api/cloud-transfer (mediaType: 'mv')
  console.log('5. 验证 cloud-service.mjs /api/cloud-transfer-mv 路由、SSRF 拦截与直链封装...');
  // 启动 mock Apple CDN 服务器（绑定与 HOOK_BASE 同源的临时端口）
  const mockCdn = http.createServer((req, res) => {
    if (req.url === '/direct/test.mp4') {
      const buf = fs.readFileSync(outMp4);
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': String(buf.length) });
      res.end(buf);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => mockCdn.listen(0, '127.0.0.1', r));
  const mockPort = mockCdn.address().port;
  process.env.AM_CLOUD_NO_LISTEN = '1';
  process.env.HOOK_BASE = `http://127.0.0.1:${mockPort}`;
  process.env.AM_CLOUD_TMPDIR = TMP_ROOT;

  const { server, isCleanableTmpEntry } = await import('../cloud-service.mjs');
  assert.equal(isCleanableTmpEntry('am_mv_abc123'), true);
  assert.equal(isCleanableTmpEntry('am_tg_mv_xyz789'), true);

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const cloudPort = server.address().port;
  try {
    // 5a. 缺少 adamId / directUrl -> 400
    const rMissing = await fetch(`http://127.0.0.1:${cloudPort}/api/cloud-transfer-mv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    assert.equal(rMissing.status, 400);

    // 5b. SSRF URL -> 400
    const rSsrf = await fetch(`http://127.0.0.1:${cloudPort}/api/cloud-transfer-mv`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ directUrl: 'http://169.254.169.254/latest/meta-data/' })
    });
    assert.equal(rSsrf.status, 400);

    // 5c. 正常直链 + noUpload: true 通过 /api/cloud-transfer (mediaType: 'mv') 分发
    const rOk = await fetch(`http://127.0.0.1:${cloudPort}/api/cloud-transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        mediaType: 'mv',
        directUrl: `http://127.0.0.1:${mockPort}/direct/test.mp4`,
        noUpload: true,
        makeThumb: true,
        lang: 'zh',
        meta: { title: '直链MV', artist: '测试', height: 360 }
      })
    });
    const jOk = await rOk.json();
    assert.equal(rOk.status, 200, `expected 200, got ${rOk.status}: ${JSON.stringify(jOk)}`);
    assert.equal(jOk.status, 'ok');
    assert.ok(fs.existsSync(jOk.data.filePath));
    assert.equal(jOk.data.width, 640);
    assert.equal(jOk.data.height, 360);
    assert.ok(jOk.data.thumbPath && fs.existsSync(jOk.data.thumbPath));
    // 回归：POSIX 下 noUpload 本地直出目录必须开放穿越位 (0711) 且产物可读 (0644)，否则 Docker Local Bot API (uid=101) stat 必报 EACCES
    if (process.platform !== 'win32') {
      const dirMode = fs.statSync(path.dirname(jOk.data.filePath)).mode & 0o777;
      const mp4Mode = fs.statSync(jOk.data.filePath).mode & 0o777;
      const thumbMode = fs.statSync(jOk.data.thumbPath).mode & 0o777;
      assert.ok((dirMode & 0o001) !== 0, `expected local share dir traversable, got 0o${dirMode.toString(8)}`);
      assert.ok((mp4Mode & 0o004) !== 0, `expected mp4 world-readable, got 0o${mp4Mode.toString(8)}`);
      assert.ok((thumbMode & 0o004) !== 0, `expected thumb world-readable, got 0o${thumbMode.toString(8)}`);
    }
    // 检查临时目录 am_mv_* 零残留
    const leftover = fs.readdirSync(TMP_ROOT).filter((n) => n.startsWith('am_mv_'));
    assert.equal(leftover.length, 0, `unexpected am_mv_ leftover: ${leftover.join(',')}`);
    console.log('✔ /api/cloud-transfer-mv 与 /api/cloud-transfer(mediaType=mv) 端到端通过且零临时目录残留');
  } finally {
    await new Promise((r) => server.close(r));
    await new Promise((r) => mockCdn.close(r));
  }

  console.log('\n🎉 MV 转存核心全部单元测试通过！');
}

runTests()
  .catch((err) => {
    console.error('❌ 测试失败:', err);
    process.exitCode = 1;
  })
  .finally(cleanup);
