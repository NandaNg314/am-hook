import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseTelegramRateLimit,
  createRateLimitError,
  runWithChatPacer,
  noteChatRateLimit,
  isGroupChatId,
  _resetChatPacersForTest,
  classifyTransferError,
  formatSkippedTracksSummary,
  buildAllFailedAlbumMessage,
  isValidSearchQuery,
  parseAppleMusicUrl,
  sanitizeLocalName,
  BotTaskQueue,
} from '../tg-bot.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test.beforeEach(() => {
  _resetChatPacersForTest();
});

test.afterEach(() => {
  _resetChatPacersForTest();
});

test('parseTelegramRateLimit: 标准 429、400 内嵌 sendMediaGroup 频控、FLOOD_WAIT 及非频控 400', () => {
  // 1) 标准 HTTP 429 + parameters.retry_after
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 429,
      description: 'Too Many Requests: retry after 12',
      parameters: { retry_after: 12 },
    }),
    { retryAfter: 12, failedMsgIndex: null }
  );

  // 2) 仅含 parameters.retry_after
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 429,
      parameters: { retry_after: 7 },
    }),
    { retryAfter: 7, failedMsgIndex: null }
  );

  // 3) sendMediaGroup 返回的 400 内嵌第 #1 条失败（0 条发出）
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: failed to send message #1 with the error message "Too Many Requests: retry after 8"',
    }),
    { retryAfter: 8, failedMsgIndex: 1 }
  );

  // 4) sendMediaGroup 返回的 400 内嵌第 #4 条失败（前 3 条可能已发出）
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: failed to send message #4 with the error message "Too Many Requests: retry after 15"',
    }),
    { retryAfter: 15, failedMsgIndex: 4 }
  );

  // 5) FLOOD_WAIT_12（独立和内嵌）
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: FLOOD_WAIT_12',
    }),
    { retryAfter: 12, failedMsgIndex: null }
  );
  assert.deepEqual(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: failed to send message #2 with the error message "FLOOD_WAIT_12"',
    }),
    { retryAfter: 12, failedMsgIndex: 2 }
  );
  assert.deepEqual(parseTelegramRateLimit('FLOOD_WAIT_12'), {
    retryAfter: 12,
    failedMsgIndex: null,
  });

  // 6) 非频控 400 / 403 / 空输入必须返回 null
  assert.equal(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: chat not found',
    }),
    null
  );
  assert.equal(
    parseTelegramRateLimit({
      ok: false,
      error_code: 400,
      description: 'Bad Request: failed to send message #1 with the error message "Wrong file identifier"',
    }),
    null
  );
  assert.equal(
    parseTelegramRateLimit({
      ok: false,
      error_code: 403,
      description: 'Forbidden: bot was blocked by the user',
    }),
    null
  );
  assert.equal(parseTelegramRateLimit(null), null);
  assert.equal(parseTelegramRateLimit(undefined), null);
  assert.equal(parseTelegramRateLimit({ ok: true, result: [] }), null);

  // 7) createRateLimitError 构造结构化属性
  const err = createRateLimitError(
    'sendMediaGroup',
    { retryAfter: 8, failedMsgIndex: 1 },
    'Bad Request: failed to send message #1 with the error message "Too Many Requests: retry after 8"'
  );
  assert.equal(err.isRateLimit, true);
  assert.equal(err.retryAfter, 8);
  assert.equal(err.failedMsgIndex, 1);
  assert.match(err.message, /sendMediaGroup/);
});

test('isGroupChatId: 准确区分群组/频道与私聊 chatId', () => {
  assert.equal(isGroupChatId(-1001234567890), true);
  assert.equal(isGroupChatId('-1001234567890'), true);
  assert.equal(isGroupChatId(-456789), true);
  assert.equal(isGroupChatId('@archive_channel'), true);
  assert.equal(isGroupChatId(123456789), false);
  assert.equal(isGroupChatId('123456789'), false);
  assert.equal(isGroupChatId(0), false);
  assert.equal(isGroupChatId(''), false);
  assert.equal(isGroupChatId(null), false);
  assert.equal(isGroupChatId(undefined), false);
});

test('runWithChatPacer: 同一群组并发调用严格串行（持锁直至发送完成）并遵守最小间隔', async () => {
  const groupId = '-100111222333';
  const timeline = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const makeTask = (id, workMs) =>
    runWithChatPacer(
      groupId,
      2,
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const start = Date.now();
        await sleep(workMs);
        const end = Date.now();
        inFlight--;
        timeline.push({ id, start, end });
        return [{ message_id: id * 10 + 1 }, { message_id: id * 10 + 2 }];
      },
      { minIntervalMs: 60, windowMs: 10000, maxPerWindow: 18 }
    );

  await Promise.all([makeTask(1, 50), makeTask(2, 50), makeTask(3, 50)]);

  assert.equal(maxInFlight, 1, '同一 chatId 的实际发送绝不允许重叠并发');
  assert.equal(timeline.length, 3);
  assert.deepEqual(
    timeline.map((t) => t.id),
    [1, 2, 3]
  );
  // 下一个任务必须在上一任务完全结束后至少等待 minIntervalMs (60ms，容忍 12ms 定时器抖动)
  assert.ok(
    timeline[1].start - timeline[0].end >= 48,
    `任务 2 距任务 1 结束仅 ${timeline[1].start - timeline[0].end}ms，预期 >= 48ms`
  );
  assert.ok(
    timeline[2].start - timeline[1].end >= 48,
    `任务 3 距任务 2 结束仅 ${timeline[2].start - timeline[1].end}ms，预期 >= 48ms`
  );
});

test('runWithChatPacer + noteChatRateLimit: 强制遵守冷却期，并在 429 异常时自动触发冷却与按 failedMsgIndex 记账', async () => {
  const groupId = '-100222333444';

  // 1) 默认缓冲验证（不阻塞执行）
  const beforeDefault = Date.now();
  const defaultUntil = noteChatRateLimit('-100999000111', 5);
  assert.ok(
    defaultUntil >= beforeDefault + 6900,
    `默认冷却截止时间应包含 retry_after(5s) + 2s 缓冲，实际增量 ${defaultUntil - beforeDefault}ms`
  );

  // 2) 显式 noteChatRateLimit 强制延后同群后续请求
  const t0 = Date.now();
  noteChatRateLimit(groupId, 0.16, { bufferMs: 0 });
  let startedAt = 0;
  await runWithChatPacer(
    groupId,
    1,
    async () => {
      startedAt = Date.now();
      return { message_id: 1 };
    },
    { minIntervalMs: 0, windowMs: 5000, maxPerWindow: 18 }
  );
  assert.ok(
    startedAt - t0 >= 135,
    `冷却期生效后任务在 ${startedAt - t0}ms 即启动，预期 >= 135ms`
  );

  // 3) 任务 A 抛 failedMsgIndex=1 的频控错误：自动给同群后续任务 B 设置冷却，且 0 条记账
  _resetChatPacersForTest();
  let failAt = 0;
  let bStartAt = 0;
  const pA = runWithChatPacer(
    groupId,
    3,
    async () => {
      failAt = Date.now();
      const err = new Error('Too Many Requests: retry after 1');
      err.isRateLimit = true;
      err.retryAfter = 0.15;
      err.failedMsgIndex = 1;
      throw err;
    },
    { minIntervalMs: 0, windowMs: 500, maxPerWindow: 3, cooldownBufferMs: 0 }
  );
  const pB = runWithChatPacer(
    groupId,
    3,
    async () => {
      bStartAt = Date.now();
      return [{ message_id: 1 }, { message_id: 2 }, { message_id: 3 }];
    },
    { minIntervalMs: 0, windowMs: 500, maxPerWindow: 3, cooldownBufferMs: 0 }
  );

  await assert.rejects(pA, (e) => e.isRateLimit === true && e.failedMsgIndex === 1);
  await pB;
  assert.ok(
    bStartAt - failAt >= 130,
    `任务 A 撞 429 后，任务 B 应等待冷却期，实际仅等 ${bStartAt - failAt}ms`
  );

  // 4) 任务 C 抛 failedMsgIndex=3 的频控错误：只记账前 2 条，导致随后 2 条任务超 maxPerWindow=3 而被窗口节流
  _resetChatPacersForTest();
  let cFailAt = 0;
  let dStartAt = 0;
  await assert.rejects(
    runWithChatPacer(
      groupId,
      4,
      async () => {
        cFailAt = Date.now();
        const err = new Error('Bad Request: failed to send message #3 with the error message "Too Many Requests: retry after 1"');
        err.isRateLimit = true;
        err.retryAfter = 0.03;
        err.failedMsgIndex = 3;
        throw err;
      },
      { minIntervalMs: 0, windowMs: 220, maxPerWindow: 3, cooldownBufferMs: 0 }
    )
  );

  await runWithChatPacer(
    groupId,
    2,
    async () => {
      dStartAt = Date.now();
      return [{ message_id: 10 }, { message_id: 11 }];
    },
    { minIntervalMs: 0, windowMs: 220, maxPerWindow: 3, cooldownBufferMs: 0 }
  );
  assert.ok(
    dStartAt - cFailAt >= 195,
    `failedMsgIndex=3 应记账 2 条并触发 220ms 窗口节流，实际仅等 ${dStartAt - cFailAt}ms`
  );
});

test('runWithChatPacer: 群组滑动窗口满额节流与过期时间戳自动驱逐', async () => {
  const groupId = '-100333444555';
  const opts = { minIntervalMs: 0, windowMs: 220, maxPerWindow: 4 };

  // 第 1 批（2 条）与第 2 批（2 条）合计 4/4，均应立即放行
  const tStart = Date.now();
  let batch1Done = 0;
  await runWithChatPacer(
    groupId,
    2,
    async () => {
      const res = [{ message_id: 1 }, { message_id: 2 }];
      batch1Done = Date.now();
      return res;
    },
    opts
  );
  await runWithChatPacer(
    groupId,
    2,
    async () => [{ message_id: 3 }, { message_id: 4 }],
    opts
  );
  assert.ok(Date.now() - tStart < 120, '前 4 条在窗口额度内应无额外节流等待');

  // 第 3 批（2 条）：4 + 2 > 4，必须等到第 1 批滚出 220ms 窗口后才执行
  let batch3Start = 0;
  await runWithChatPacer(
    groupId,
    2,
    async () => {
      batch3Start = Date.now();
      return [{ message_id: 5 }, { message_id: 6 }];
    },
    opts
  );
  const waitedSinceBatch1 = batch3Start - batch1Done;
  assert.ok(
    waitedSinceBatch1 >= 200,
    `窗口超额后第 3 批应在 batch1 滚出窗口 (>=200ms) 后启动，实际仅 ${waitedSinceBatch1}ms`
  );

  // 等待整个窗口完全过期，旧时间戳被驱逐后，第 4 批（4 条）应立刻放行
  await sleep(250);
  const t4 = Date.now();
  let batch4Start = 0;
  await runWithChatPacer(
    groupId,
    4,
    async () => {
      batch4Start = Date.now();
      return [{ message_id: 7 }, { message_id: 8 }, { message_id: 9 }, { message_id: 10 }];
    },
    opts
  );
  assert.ok(
    batch4Start - t4 < 80,
    `窗口过期驱逐后第 4 批应立即放行，实际耗时 ${batch4Start - t4}ms`
  );
});

test('runWithChatPacer: 私聊与归档群完全隔离（归档群占锁/冷却不阻塞私聊，私聊不受群组窗口限制）', async () => {
  const archiveGroupId = '-100777888999';
  const privateChatId = 123456789;

  // 给归档群施加长耗时占锁 + 长冷却期
  let groupFinishedAt = 0;
  const groupTask = runWithChatPacer(
    archiveGroupId,
    5,
    async () => {
      await sleep(220);
      groupFinishedAt = Date.now();
      return [{ message_id: 1 }];
    },
    { minIntervalMs: 500, windowMs: 10000, maxPerWindow: 5 }
  );
  noteChatRateLimit(archiveGroupId, 1, { bufferMs: 0 });

  // 稍等让 groupTask 拿到锁，随后并发在私聊连续发 2 批（总数超过 maxPerWindow=2），应立刻完成且早于群任务结束
  await sleep(20);
  const privStart = Date.now();
  await runWithChatPacer(
    privateChatId,
    3,
    async () => [{ message_id: 101 }, { message_id: 102 }, { message_id: 103 }],
    { minIntervalMs: 0, windowMs: 10000, maxPerWindow: 2 }
  );
  await runWithChatPacer(
    privateChatId,
    3,
    async () => [{ message_id: 104 }, { message_id: 105 }, { message_id: 106 }],
    { minIntervalMs: 0, windowMs: 10000, maxPerWindow: 2 }
  );
  const privDoneAt = Date.now();

  assert.equal(groupFinishedAt, 0, '私聊完成时归档群的长任务仍在执行，证明二者互不阻塞');
  assert.ok(
    privDoneAt - privStart < 100,
    `私聊不应受归档群锁或群组窗口限制，实际耗时 ${privDoneAt - privStart}ms`
  );

  await groupTask;
});

test('红队回归: 超大 retryAfter 钳制防 setTimeout 32-bit 溢出，且 chatId 空白与大小写归一化共享同锁', async () => {
  // 1) 超大 retry after 9999999999 必须钳制到 <= 86400 秒，防止 32-bit 溢出成 1ms 忙等死循环
  const clamped = parseTelegramRateLimit({
    ok: false,
    error_code: 429,
    description: 'Too Many Requests: retry after 9999999999',
    parameters: { retry_after: 9999999999 },
  });
  assert.ok(clamped && clamped.retryAfter <= 86400, `retryAfter 应被钳制 <= 86400，实际 ${clamped?.retryAfter}`);

  // 2) 带空格的负数群 ID 与不同大小写的 @channel 必须命中同一个 pacer 串行锁
  let inFlight = 0;
  let maxInFlight = 0;
  const runOne = (cid) =>
    runWithChatPacer(
      cid,
      1,
      async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(40);
        inFlight--;
        return { message_id: 1 };
      },
      { minIntervalMs: 0, windowMs: 10000, maxPerWindow: 18 }
    );
  await Promise.all([runOne(' -100555666 '), runOne('-100555666')]);
  assert.equal(maxInFlight, 1, '带空白字符的同一群 ID 必须共享同一串行锁');

  maxInFlight = 0;
  await Promise.all([runOne('@ArchiveChan'), runOne(' @archivechan ')]);
  assert.equal(maxInFlight, 1, '不同大小写的同一 @channel 必须共享同一串行锁');
});

test('classifyTransferError: 统一错误契约精确分流，严禁把 500/502/超时/限流甩锅土区', () => {
  const reg = classifyTransferError({ errorCode: 'REGION_UNAVAILABLE', error: 'no asset' }, 451);
  assert.equal(reg.category, 'REGION_UNAVAILABLE');
  assert.equal(reg.retryable, false);
  assert.match(reg.userMessage(false), /土耳其区账号没有这个资源/);
  assert.match(reg.userMessage(true), /Turkey storefront account/);

  const mv = classifyTransferError({ errorCode: 'MEDIA_TYPE_MV', msg: 'mv' }, 422);
  assert.equal(mv.category, 'MEDIA_TYPE_MV');
  assert.equal(mv.retryable, false);
  assert.match(mv.userMessage(false), /\/mv/);

  const m4p = classifyTransferError({ errorCode: 'CLASSIC_M4P_ONLY' }, 422);
  assert.equal(m4p.category, 'CLASSIC_M4P_ONLY');
  assert.equal(m4p.retryable, false);

  const rl = classifyTransferError({ errorCode: 'UPSTREAM_RATE_LIMITED' }, 429);
  assert.equal(rl.category, 'UPSTREAM_RATE_LIMITED');
  assert.match(rl.userMessage(false), /限流/);

  const sess = classifyTransferError({ errorCode: 'SESSION_EXPIRED' }, 503);
  assert.equal(sess.category, 'SESSION_EXPIRED');
  assert.equal(sess.retryable, false);
  assert.match(sess.userMessage(false), /会话异常/);

  const to = classifyTransferError({ errorCode: 'UPSTREAM_TIMEOUT' }, 504);
  assert.equal(to.category, 'UPSTREAM_TIMEOUT');
  assert.match(to.userMessage(false), /超时/);

  // 500 / 502 绝不能甩锅给土区无资源
  const e500 = classifyTransferError({ error: 'internal decrypt crash' }, 500);
  assert.equal(e500.category, 'OTHER');
  assert.equal(e500.retryable, true);
  assert.equal(e500.userMessage(false), 'internal decrypt crash');

  const e502 = classifyTransferError({ msg: 'Bad Gateway' }, 502);
  assert.equal(e502.category, 'OTHER');
  assert.doesNotMatch(e502.userMessage(false), /土耳其区/);
});

test('formatSkippedTracksSummary & buildAllFailedAlbumMessage: 三分类拆分与全辑失败精准归因', () => {
  const skipped = [
    { track: { name: 'Song A' }, category: 'REGION_UNAVAILABLE', error: '我们当前土耳其区账号没有这个资源' },
    { track: { name: 'Bonus Video' }, category: 'MEDIA_TYPE_MV', error: 'MV 视频，请发 /mv 单独下载' },
    { track: { name: 'Song B' }, category: 'UPSTREAM_TIMEOUT', error: '请求超时，请稍后重试' },
  ];
  const summaryZh = formatSkippedTracksSummary(skipped, false);
  assert.match(summaryZh, /🚫.*土耳其区账号无资源（1 首）/);
  assert.match(summaryZh, /🎬.*专辑内附赠 MV 视频（1 首/);
  assert.match(summaryZh, /⚠️.*下载\/系统错误（1 首）/);
  assert.match(summaryZh, /请求超时/);

  const allRegionMsg = buildAllFailedAlbumMessage([skipped[0]], '专辑', false);
  assert.match(allRegionMsg, /土耳其区账号均未上架/);

  const allSysMsg = buildAllFailedAlbumMessage([skipped[2]], '专辑', false);
  assert.match(allSysMsg, /请求超时/);
  assert.doesNotMatch(allSysMsg, /土耳其区账号均未上架/);
});

test('isValidSearchQuery & parseAppleMusicUrl & sanitizeLocalName: 中文单字搜索、歌单正则边界与视频扩展名保留', () => {
  // 单字中文歌名允许，纯标点和单英文字母拒绝
  assert.equal(isValidSearchQuery('晴'), true);
  assert.equal(isValidSearchQuery('默'), true);
  assert.equal(isValidSearchQuery('U2'), true);
  assert.equal(isValidSearchQuery('a'), false);
  assert.equal(isValidSearchQuery('。'), false);
  assert.equal(isValidSearchQuery('!!!'), false);
  assert.equal(isValidSearchQuery('/mv 晴'), false);
  assert.equal(isValidSearchQuery('https://example.com'), false);

  // 歌单正则必须要求域名边界或独立整行 pl.xxx
  assert.deepEqual(
    parseAppleMusicUrl('https://music.apple.com/us/playlist/top-100/pl.d25f5d1181894928af76c85c967f8f31'),
    { type: 'playlist', storefront: 'us', playlistId: 'pl.d25f5d1181894928af76c85c967f8f31' }
  );
  assert.deepEqual(
    parseAppleMusicUrl('pl.u-6mo4lZyUB123456'),
    { type: 'playlist', storefront: 'hk', playlistId: 'pl.u-6mo4lZyUB123456' }
  );
  assert.equal(parseAppleMusicUrl('check impl.js please'), null);
  assert.equal(parseAppleMusicUrl('my pl.txt file'), null);
  assert.equal(parseAppleMusicUrl('hello pl.12345678 world'), null);

  // sanitizeLocalName 保留 .mp4 / .m4v / .mov
  const longBase = '周杰伦_'.repeat(50);
  assert.ok(sanitizeLocalName(`${longBase}.mp4`, 60).endsWith('.mp4'));
  assert.ok(sanitizeLocalName(`${longBase}.m4v`, 60).endsWith('.m4v'));
  assert.ok(sanitizeLocalName(`${longBase}.mov`, 60).endsWith('.mov'));
});

test('BotTaskQueue: 默认并发 2 并行运行，队列位次更新非阻塞且不覆写已启动任务', async () => {
  const notified = [];
  const q = new BotTaskQueue(2, {
    notifyFn: async (item, pos, _text, isUpdate) => {
      await sleep(30);
      notified.push({ name: item.meta.name, pos, isUpdate, stateAtEnd: item.state });
    }
  });

  let inFlight = 0;
  let maxInFlight = 0;
  const order = [];
  const runTask = (name, type, ms) =>
    q.enqueue({ chatId: 1, messageId: 10, type, name }, async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      order.push(`start:${name}`);
      await sleep(ms);
      inFlight--;
      order.push(`end:${name}`);
      return name;
    });

  const p1 = runTask('mv1', 'mv', 80);
  const p2 = runTask('album1', 'album', 80);
  const p3 = runTask('album2', 'album', 20);
  const p4 = runTask('song1', 'song', 20); // 单曲应优先插队到 album2 前

  const results = await Promise.all([p1, p2, p3, p4]);
  assert.deepEqual(results, ['mv1', 'album1', 'album2', 'song1']);
  assert.equal(maxInFlight, 2, '并发上限为 2 时前两个重任务应真正并行执行');
  assert.ok(
    order.indexOf('start:song1') < order.indexOf('start:album2'),
    `单曲应优先于排队中的专辑启动，实际顺序: ${order.join(', ')}`
  );
  // 校验位次通知被发送时未阻塞任务启动
  assert.ok(notified.length >= 1);
});
