import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const require = createRequire(import.meta.url);
const { reviewLines } = require('../../dist/modules/episodes/speaker-review.js');
test('拟声词被安排独立人物要复核，动作句建议旁白，明确署名与人工分配不误改', () => {
  const roles = ['旁白', '拟音', '守门人'].map((name, i) => ({ id: i ? String(i) : 'narrator', name, aliases: [] }));
  const src = ['砰！', '守门人点了点头，转身离去。', '拟音：砰！', '啪！'];
  let at = 0;
  const lines = src.map((body, i) => ({
    id: 'l' + i,
    body: i === 2 ? '砰！' : body,
    characterId: i === 1 ? '2' : '1',
    listeners: [],
    manualFields: i === 3 ? ['speaker'] : [],
    sources: [{ startOffset: at, endOffset: (at += body.length) }],
  }));
  const result = reviewLines(lines, roles, src.join(''));
  assert.deepEqual(
    result.map((r) => r.suggestedId),
    ['narrator', 'narrator', undefined, undefined]
  );
  assert.deepEqual(
    result.map((r) => r.level),
    ['conflict', 'check', 'clear', 'clear']
  );
  assert.equal(lines[0].characterId, '1');
});
const root = require('node:path').resolve(import.meta.dirname, '../../../..');
const { firstBookMatch, matchShuqi } = require('../../dist/modules/books/search.js');
const {
  enableProductionLogs,
  flushProductionLogs,
  traceRendererRequest,
  logDiagnostic,
  observeWorker,
  traceReceipt,
} = require('../../dist/infrastructure/logging/index.js');

test('开发日志遵守环境与开关，写盘异常不影响业务结果，失败、恢复、回执仅留白名单', async (t) => {
  const fs = require('node:fs/promises');
  const written = [];
  const mkdir = t.mock.method(fs, 'mkdir', async (dir) => {
    assert.equal(dir, join(root, '.log'));
  });
  t.mock.method(fs, 'appendFile', async (name, data) => {
    written.push({ name, ...JSON.parse(data) });
  });
  t.after(() => enableProductionLogs(true, undefined, false));
  for (const [packaged, env, enabled] of [
    [false, undefined, false],
    [false, undefined, true],
    [false, root, false],
    [true, root, true],
    [false, join(root, 'apps'), true],
    [false, root, 1],
  ]) {
    enableProductionLogs(packaged, env, enabled);
    await traceRendererRequest('works:get', ['w'], () => logDiagnostic('director', 'skip'));
  }
  await flushProductionLogs();
  assert.equal(mkdir.mock.callCount(), 0);
  enableProductionLogs(false, root, true);
  let worker;
  await traceRendererRequest(
    'studio-tasks:start',
    [{ mode: 'prepare', input: { operationId: 'P1', workId: 'w', episodeId: 'e', text: '不可写入原文' } }],
    async () => {
      worker = observeWorker(new EventEmitter());
      logDiagnostic('director', 'plan-validation-failed', {
        meta: {
          attempt: 1,
          rule: 'missing',
          segmentIndex: 2,
          lineIndex: 1,
          receivedLineIndex: 3,
          completedChunks: 1,
          raw: '不可写入回复',
          token: 'secret',
          url: 'https://test',
          voiceId: 'sk-secret',
        },
      });
      return { state: 'paused', completedChunks: 1 };
    }
  );
  worker.emit('message', { type: 'receipt', receipt: { output: 42, finishReason: 'length', body: '不可写入正文' } });
  await traceRendererRequest('studio-tasks:control', [{ id: 'P1' }], () => {
    logDiagnostic('director', 'plan-validated', { meta: { attempt: 2, segmentIndex: 2, validationAfter: 'passed' } });
    return { state: 'succeeded' };
  });
  await traceRendererRequest('episodes:confirm', [{ jobId: 'J2' }], () => {
    traceReceipt(
      {
        prepare: () => ({
          get: () => ({
            workId: 'w',
            episodeId: 'e',
            state: 'unknown',
            failureStage: 'body',
            remote_receipt: 'https://private',
            providerRequestId: 'P123',
          }),
        }),
      },
      'R3'
    );
  });
  await flushProductionLogs();
  assert.ok(written.length > 6);
  for (const row of written) {
    assert.match(row.name, /[\\/]\.log[\\/]\d{4}-\d{2}-\d{2}\.jsonl$/);
    assert.doesNotMatch(JSON.stringify(row), /不可写入|secret|https:/);
  }
  const first = written.find((x) => x.event === 'plan-validation-failed');
  assert.equal(first.traceId, 'P1');
  assert.equal(first.receivedLineIndex, 3);
  assert.equal(first.level, 'error');
  assert.equal(written.find((x) => x.scope === 'worker').traceId, 'P1');
  assert.equal(written.find((x) => x.event === 'plan-validated').attempt, 2);
  assert.equal(written.find((x) => x.state === 'unknown').traceId, 'J2');
  assert.equal(written.find((x) => x.state === 'unknown').requestId, 'R3');
  let sent = 0;
  mkdir.mock.mockImplementation(async () => {
    throw new Error('ENOSPC');
  });
  const result = await traceRendererRequest('episodes:confirm', [{ jobId: 'J3' }], () => {
    sent++;
    return { ok: true };
  });
  await flushProductionLogs();
  assert.equal(sent, 1);
  assert.equal(result.ok, true);
});

test('中文网文必须同一结果书名、作者、简介均有效，拒绝拼接和外部跳转', () => {
  const html =
    '<title>搜索结果-书旗网</title><div class="matchbook"><a class="bname" href="/book/7380435.html"><em>阴间</em>神探</a><div class="bauthor">作者：道门老九</div><p class="bookDesc">这是一条测试简介，只有标题与作者相同才算匹配。</p></div><ul class="searchlist-main"><li><a class="ellipsis" href="/book/3.html">其他</a><p class="book-autor">另外一位</p></li></ul>';
  assert.equal(matchShuqi(html, '《阴间神探》', '道门老九').url, 'https://t.shuqi.com/cover/7380435');
  assert.equal(matchShuqi(html, '阴间神探', '另外一位'), null);
  assert.equal(matchShuqi(html.replace('/book/', 'https://example.org/book/'), '阴间神探', '道门老九'), null);
  assert.equal(matchShuqi(html.replace('这是一条', '暂无简介'), '阴间神探', '道门老九'), null);
  assert.throws(() => matchShuqi('blocked', '阴间神探', '道门老九'), /BOOK_SEARCH_UNAVAILABLE/);
});

test('并发查书区分无匹配、部分失败、全失败，首个有效命中不等卡住的来源', async () => {
  const fail = () => Promise.reject(new Error('timeout'));
  assert.equal(await firstBookMatch([Promise.resolve(null), Promise.resolve(null)]), null);
  await assert.rejects(firstBookMatch([fail(), Promise.resolve(null)]), /BOOK_SEARCH_PARTIAL/);
  await assert.rejects(firstBookMatch([fail(), fail()]), /BOOK_SEARCH_UNAVAILABLE/);
  const hit = { url: 'https://t.shuqi.com/cover/7380435', excerpt: 'test' };
  assert.equal(await firstBookMatch([fail(), new Promise(() => {}), Promise.resolve(hit)]), hit);
});

test('千问已返回响应后即使进度回调缺失或抛错也只读原回执，不重发', async (t) => {
  const { qwenTransport } = require('../../dist/modules/voices/qwen.js');
  const transport = t.mock.method(require('undici'), 'request', async () => ({
    statusCode: 200,
    body: [Buffer.from('{"request_id":"ok"}')],
  }));
  for (const opts of [
    { purpose: 'recording' },
    {
      purpose: 'recording',
      onHeaders() {
        throw new Error('display');
      },
    },
  ]) {
    const res = await qwenTransport.post(
      { workspaceId: 'local-demo', apiKey: 'offline', proxyUrl: null },
      'SpeechSynthesizer',
      {},
      new AbortController().signal,
      opts
    );
    assert.equal(res.body.request_id, 'ok');
  }
  assert.equal(transport.mock.callCount(), 2);
});
