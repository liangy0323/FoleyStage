/**
 * R3 专项单元测试：
 * 1. 独立提示词注册表完整性（版本、输出校验、回归样例）
 * 2. 彻底废除 JSON 字符串前缀判断：调整 JSON 字段顺序甚至省略 indexedLines 字段，仍严格按 planFormat 解析系统提示词
 * 3. 上下文按需组装、优先级预算裁剪、语义边界/UTF-16 代理对安全与无整本小说首集降级
 * 4. ai_steps 持久化 prompt_version / first_response_ms / 脱敏 context_meta_json，缺失用量严禁写 0
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { createInProcessAgentWorker, startLlmReplayServer } from '../support/llm-replay/index.mjs';

const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const {
  ALL_PROMPT_SPECS,
  resolvePromptForTask,
  episodePlanPromptVersion,
  validateLineDeliveries,
  validateSoundCuesAgainstLines,
} = require('../../dist/agent/prompts/index.js');
const {
  buildPrepareChunkContext,
  buildDirectorChatContext,
  trimTextAtSemanticBoundary,
} = require('../../dist/agent/context/index.js');
const { executeTask } = require('../../dist/agent/runtime/execute.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { clearDiagnostics, readRecentDiagnostics } = require('../../dist/infrastructure/logging/index.js');

const plainCodec = {
  encrypt: async (v) => Buffer.from(v, 'utf8'),
  decrypt: async (v) => Buffer.from(v).toString('utf8'),
};

const openTempDb = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-r3-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  initializeDatabase(dir);
  const db = getDatabase();
  db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(path.join(dir, 'workroot'));
  return db;
};

it('R3-1：所有独立提示词均维护版本、系统提示词、结构校验与回归样例，且严格按显式 planFormat 路由而非 JSON 前缀', async (t) => {
  assert.ok(ALL_PROMPT_SPECS.length >= 8);
  for (const spec of ALL_PROMPT_SPECS) {
    assert.ok(spec.id.length > 0);
    assert.match(spec.version, /@\d+\.\d+\.\d+/);
    assert.ok(spec.buildSystemPrompt().length > 20);
    assert.ok(spec.regressionSample.description.length > 0);
  }

  // 验证演播指导与独立音效共享校验器
  const deliveryCheck = validateLineDeliveries([
    { id: 'L1', direction: '平静' },
    { id: 'L2', direction: '听见敲门后猛然停顿，压低声音反问' },
  ]);
  assert.equal(deliveryCheck.ok, false);
  assert.deepEqual(deliveryCheck.weakLineIds, ['L1']);

  const cueCheck = validateSoundCuesAgainstLines(
    [
      {
        id: 'c1',
        kind: 'sfx',
        label: '敲门两下',
        libraryItemId: 'missing-id',
        startLineId: 'L1',
        endLineId: null,
        anchorKind: 'end',
        anchorRatio: null,
        offsetMs: 0,
        waitBeforeLineId: null,
        playMode: 'once',
        gainDb: -4,
        fadeInMs: 0,
        fadeOutMs: 0,
      },
      {
        id: 'c2',
        kind: 'sfx',
        label: '无效锚点',
        libraryItemId: null,
        startLineId: 'NO_SUCH_LINE',
        endLineId: null,
        anchorKind: 'start',
        anchorRatio: null,
        offsetMs: 0,
        waitBeforeLineId: null,
        playMode: 'once',
        gainDb: 0,
        fadeInMs: 0,
        fadeOutMs: 0,
      },
    ],
    new Set(['L1', 'L2']),
    new Set(['real-lib-id'])
  );
  assert.equal(cueCheck.valid.length, 1);
  assert.equal(cueCheck.valid[0].libraryItemId, null);
  assert.deepEqual(cueCheck.droppedCueIds, ['c2']);
  assert.deepEqual(cueCheck.unmatchedLibraryIds, ['missing-id']);

  // 关键验证：把 indexedLines 放到 JSON 末尾，或干脆不放，仅凭 planFormat:'indexed_script' 就能精准命中短协议；
  // 反之把 indexedLines:true 放在 JSON 开头但 planFormat:'full'，绝不会误走短协议！
  const replay = await startLlmReplayServer({
    entries: [
      { kind: 'chunks', json: { ok: 1 }, usage: null },
      { kind: 'chunks', json: { ok: 2 }, usage: null },
    ],
  });
  t.after(() => replay.close());

  const runDirect = async (planFormat, context) => {
    const events = [];
    await executeTask(
      {
        type: 'start',
        kind: 'prepare',
        planFormat,
        context,
        connection: {
          provider: 'custom',
          model: 'replay',
          effort: null,
          baseUrl: replay.baseUrl,
          apiKey: 'sk-replay-secret-should-never-leak',
          proxyUrl: null,
        },
        budget: { steps: 1, tools: 0, tokens: 32000, timeout: 10000 },
      },
      new AbortController().signal,
      (e) => events.push(e),
      async () => ''
    );
    return events;
  };

  // 调用 1：JSON 中完全不含 indexedLines 前缀（且放末尾），显式 planFormat='indexed_script'
  const ev1 = await runDirect('indexed_script', JSON.stringify({ workTitle: '乱序测试', indexedLines: true }));
  assert.ok(ev1.some((e) => e.type === 'complete'));
  assert.match(replay.requests[0].body.messages[0].content, /不要抄写台词/);

  // 调用 2：JSON 开头故意放 {"indexedLines":true,...}，但显式 planFormat='full'
  const ev2 = await runDirect('full', JSON.stringify({ indexedLines: true, workTitle: '完整模式测试' }));
  assert.ok(ev2.some((e) => e.type === 'complete'));
  assert.doesNotMatch(replay.requests[1].body.messages[0].content, /不要抄写台词/);

  assert.equal(resolvePromptForTask('prepare', { planFormat: 'indexed_script' }).version, episodePlanPromptVersion('indexed_script'));
  replay.assertConsumed();
});

it('R3-2：按需上下文预算裁剪保留目标原文/选区，语义边界不截断 UTF-16 代理对，且无整本小说不编造大纲与记忆', () => {
  // 代理对安全校验（含 emoji/扩展汉字）
  const surrogateText = '第一句叙述完结。' + '𠀀'.repeat(15) + '。第二句继续。';
  const trimmed = trimTextAtSemanticBoundary(surrogateText, 12);
  // 绝不能以孤立高代理项结尾
  const lastCode = trimmed.charCodeAt(trimmed.length - 1);
  assert.equal(lastCode >= 0xd800 && lastCode <= 0xdbff, false);

  // 无整本小说（storyOutline=null, actingMemory=[]）：绝不伪造大纲或记忆
  const minimal = buildPrepareChunkContext({
    workId: 'w1',
    episodeId: 'e1',
    bookRev: 0,
    sourceRev: 1,
    workTitle: '首集粘贴作品',
    workSynopsis: '',
    storyOutline: null,
    needOpeningOutline: true,
    episodeNumber: 1,
    episodeTitle: '第 1 集',
    mode: 'adapt',
    planFormat: 'full',
    chunkIndex: 0,
    totalChunks: 1,
    cast: [{ id: 'narrator', name: '旁白', roleType: 'narrator', storyProfile: '', aliases: [], voiceId: null }],
    actingMemory: [],
    localSoundLibrary: [],
    previousTail: [],
    manuscriptChunk: '夜雨落下来，门被推开。',
  });
  const parsedMinimal = JSON.parse(minimal.payload);
  assert.equal(parsedMinimal.storyOutline, null);
  assert.equal('actingMemory' in parsedMinimal, false);
  assert.equal(minimal.meta.sources.hasFullBookOutline, false);
  assert.equal(minimal.meta.sources.actingMemoryCount, 0);

  // 超预算裁剪：压小 budgetBytes，验证优先裁剪非出场角色与无关素材，同时保留目标原文与记录 trimmedSections
  const hugeCast = Array.from({ length: 40 }, (_, i) => ({
    id: `c-${i}`,
    name: i === 0 ? '林夏' : `路人${i}`,
    roleType: i === 0 ? 'lead' : 'supporting',
    storyProfile: '这是一段很长的非出场角色设定描述。'.repeat(20),
    aliases: [],
    voiceId: null,
  }));
  const hugeAssets = Array.from({ length: 60 }, (_, i) => ({
    id: `a-${i}`,
    kind: 'sfx',
    name: i === 0 ? '木门敲击' : `无关声音${i}`,
    group: '室内',
    hint: '一段素材提示词'.repeat(10),
    assetId: `asset-${i}`,
  }));
  const budgeted = buildPrepareChunkContext({
    workId: 'w1',
    episodeId: 'e1',
    bookRev: 2,
    sourceRev: 1,
    workTitle: '预算测试剧',
    workSynopsis: '简介'.repeat(50),
    storyOutline: '故事背景。'.repeat(500),
    needOpeningOutline: false,
    episodeNumber: 1,
    episodeTitle: '第 1 集',
    mode: 'adapt',
    planFormat: 'full',
    chunkIndex: 0,
    totalChunks: 1,
    cast: hugeCast,
    actingMemory: [],
    localSoundLibrary: hugeAssets,
    previousTail: [{ speaker: '旁白', body: '前文最后一句。', direction: '沉稳' }],
    manuscriptChunk: '林夏听见木门敲击两声，立刻压低脚步。',
    budgetBytes: 4500,
  });
  const parsedBudgeted = JSON.parse(budgeted.payload);
  assert.equal(parsedBudgeted.manuscriptChunk, '林夏听见木门敲击两声，立刻压低脚步。');
  assert.ok(budgeted.meta.trimmedSections.includes('inactiveCast'));
  assert.ok(budgeted.meta.finalBytes < budgeted.meta.rawBytes);
  assert.ok(budgeted.meta.finalBytes <= budgeted.meta.budgetBytes);
  assert.equal(trimTextAtSemanticBoundary('🌙夜', 1), '');
  assert.equal(JSON.stringify(budgeted.meta).includes('林夏听见木门敲击两声'), false);

  // 导演台预算裁剪：优先保留选中台词与作者要求
  const manyLines = Array.from({ length: 40 }, (_, i) => ({
    id: `L${i + 1}`,
    position: i + 1,
    sceneId: 's1',
    characterId: 'narrator',
    publicName: '旁白',
    unresolvedName: null,
    body: `第${i + 1}句测试台词内容，`.repeat(15),
    expression: '克制',
    intent: '推进',
    direction: '保持低沉稳定的叙述节奏与停顿'.repeat(5),
    gapAfterMs: 300,
    manualFields: [],
    listeners: [],
    triggers: [],
  }));
  const directorBuilt = buildDirectorChatContext({
    detail: {
      work: {
        id: 'w1',
        title: '导演裁剪测试',
        outlineMd: '档案'.repeat(1000),
        characters: [{ id: 'narrator', name: '旁白', roleType: 'narrator', storyProfile: '' }],
      },
      episode: { id: 'e1', index: 1, title: '第 1 集', mode: 'script', scriptRev: 3, sourceRev: 1 },
      context: { intro: '构思' },
      scenes: [{ id: 's1', direction: '压低' }],
      lines: manyLines,
      segments: [{ id: 'seg1', lineIds: manyLines.map((l) => l.id), reason: '测试', sceneSound: null }],
      soundCues: [],
      directorMessages: Array.from({ length: 8 }, (_, i) => ({
        id: `m-${i}`,
        speaker: i % 2 === 0 ? 'author' : 'assistant',
        body: '历史讨论'.repeat(80),
        createdAtMs: i,
      })),
    },
    bookRev: 2,
    selectedLineIds: ['L20'],
    authorRequest: '把第20句再压低一些',
    actingMemory: [],
    budgetBytes: 6000,
  });
  const parsedDir = JSON.parse(directorBuilt.payload);
  assert.ok(directorBuilt.meta.finalBytes <= directorBuilt.meta.budgetBytes);
  assert.equal(parsedDir.authorRequest, '把第20句再压低一些');
  assert.ok(parsedDir.lines.some((l) => l.id === 'L20'));
  assert.ok(parsedDir.lines.length < manyLines.length);
  assert.ok(directorBuilt.meta.trimmedSections.includes('nonSelectedLines'));
});

it('R3-3：ai_steps 真实持久化 prompt_version、first_response_ms 与脱敏 context_meta_json，缺失用量严禁写 0', async (t) => {
  const db = openTempDb(t);
  clearDiagnostics();
  const replay = await startLlmReplayServer({
    entries: [
      {
        kind: 'chunks',
        thinking: ['分析脚本'],
        paceMs: 10,
        json: {
          lines: [
            { id: 'L1', sceneId: 's1', direction: '压低语速起句，门外有轻微风声' },
            { id: 'L2', sceneId: 's1', direction: '听见动静后急促追问，尾音略微上扬' },
          ],
          scenes: [{ id: 's1', direction: '雨夜旧宅低沉紧张' }],
          segments: [{ id: 'seg1', lineIds: ['L1', 'L2'], reason: '连续起句与追问' }],
          soundCues: [],
          directorIntro: '紧张开篇',
        },
        // 故意省略 usage，验证系统绝不把未知用量记录成虚假的 0！
        usage: null,
      },
    ],
  });
  t.after(() => replay.close());

  const settings = new SettingsService(db, plainCodec);
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'R3观测模型',
    fields: {
      model: 'mock-r3',
      baseUrl: replay.baseUrl,
      apiKey: 'sk-r3-super-secret-token',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });

  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessAgentWorker() });
  const secretSentence = '林夏：这本手稿里有绝不能写入日志的私密句子。';
  const { workId, episodeId } = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '观测测试', defaultMode: 'script' },
    mode: 'script',
    manuscriptText: `旁白：雨夜推门。\n${secretSentence}`,
  });

  const res = await episodes.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, () => {});
  assert.equal(res.state, 'succeeded', JSON.stringify(res));
  assert.equal(res.usage.calls, 1);
  assert.equal(res.usage.missing, 1);
  assert.equal(res.usage.knownTokens, 0);

  const step = db.prepare("SELECT * FROM ai_steps WHERE kind = 'model' AND phase = 'plan'").get();
  assert.equal(step.prompt_version, 'episode-plan@2.1.0:indexed_script');
  assert.equal(typeof step.first_response_ms, 'number');
  assert.ok(step.first_response_ms >= 0);
  // 缺失 Token 用量必须保留 SQL NULL，绝不写 0
  assert.equal(step.input_tokens, null);
  assert.equal(step.output_tokens, null);
  assert.equal(step.total_tokens, null);

  const meta = JSON.parse(String(step.context_meta_json));
  assert.equal(meta.taskKind, 'prepare');
  assert.equal(meta.planFormat, 'indexed_script');
  assert.equal(meta.sources.workId, workId);
  assert.equal(meta.sources.episodeId, episodeId);
  assert.equal(meta.sources.sourceRev, 1);
  // 脱敏校验：绝不记录小说正文或 API Key
  assert.equal(String(step.context_meta_json).includes('绝不能写入日志'), false);
  assert.equal(String(step.context_meta_json).includes('sk-r3-super-secret'), false);

  const logs = readRecentDiagnostics('agent');
  assert.ok(logs.length >= 1);
  assert.equal(JSON.stringify(logs).includes('sk-r3-super-secret'), false);
  assert.equal(JSON.stringify(logs).includes('绝不能写入日志'), false);
  replay.assertConsumed();
});
