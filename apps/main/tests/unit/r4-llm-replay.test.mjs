/**
 * R4 无密钥模型离线回放套件：
 * 覆盖全部 9 类标准业务场景（清洗、选角提取、说话人归属、旁白/角色声音设计、剧本分段+演播指导+音效匹配、
 * 导演讨论与局部提案、输出截断自动拆段、429 限流与挂起确定性取消），每次运行强制 assertConsumed()。
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createInProcessAgentWorker, startLlmReplayServer } from '../support/llm-replay/index.mjs';

const require = createRequire(import.meta.url);
const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/llm-replay');

const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { reviewNoise } = require('../../dist/modules/director/worker-call.js');
const { AgentService } = require('../../dist/agent/runtime/service.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { createWorksService } = require('../../dist/modules/works/index.js');

const plainCodec = {
  encrypt: async (v) => Buffer.from(v, 'utf8'),
  decrypt: async (v) => Buffer.from(v).toString('utf8'),
};

const setupEnv = async (t, baseUrl) => {
  closeDatabase();
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-r4-replay-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  initializeDatabase(dir);
  const db = getDatabase();
  db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(path.join(dir, 'workroot'));
  const settings = new SettingsService(db, plainCodec);
  const saved = await settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '离线回放模型',
    fields: {
      model: 'replay-v1',
      baseUrl,
      apiKey: 'sk-offline-replay-no-cost',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });
  const providerId = saved.models.find((m) => m.label === '离线回放模型').id;
  await settings.apply({ type: 'activateModel', id: providerId });
  return { db, settings, providerId };
};

it('R4 回放-1：小说广告清洗（移除抓取水印，保留故事正文与对话）', async (t) => {
  const replay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'manuscript-clean') });
  t.after(() => replay.close());
  const { settings } = await setupEnv(t, replay.baseUrl);
  const connection = await settings.chatConnection();

  const text = [
    '提示：最新章节每日更新，感谢支持正版。',
    '暴雨砸在车窗上，宋怀昭念出屏幕上的一行旧网址：“archive.city.test 还在。”',
  ].join('\n');

  const removed = await reviewNoise([text], createInProcessAgentWorker(), connection, new AbortController().signal);
  assert.equal(removed.length, 1);
  assert.match(removed[0], /最新章节/);
  replay.assertConsumed();
});

it('R4 回放-2：角色提取与旁白独立声线建议（男中年旁白 + 宋怀昭 + 导航电子女声）', async (t) => {
  const replay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'character-extract') });
  t.after(() => replay.close());
  const { db, settings } = await setupEnv(t, replay.baseUrl);
  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessAgentWorker() });

  const res = await episodes.extractCast({
    operationId: randomUUID(),
    workTitle: '半间古屋',
    mode: 'adapt',
    excerpt:
      '雨点砸在挡风玻璃上。导航电子女声播报：“前方路口右转，已为您重新规划夜间路线。”宋怀昭皱眉道：“破车机，回家这条路闭着眼都能开。”',
  });
  assert.equal(res.ok, true, JSON.stringify(res));
  assert.equal(res.narrator?.gender, 'male');
  assert.equal(res.narrator?.ageBand, 'middle');
  assert.deepEqual(
    res.candidates.map((c) => [c.name, c.gender, c.ageBand]),
    [
      ['宋怀昭', 'male', 'young'],
      ['导航电子女声', 'female', 'young'],
    ]
  );
  replay.assertConsumed();
});

it('R4 回放-3：复杂对话说话人归属（旁白/电子女声/男主/旁白连续归属与触发关系）', async (t) => {
  const replay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'speaker-attribution') });
  t.after(() => replay.close());
  const { db, settings } = await setupEnv(t, replay.baseUrl);
  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessAgentWorker() });

  const manuscript = [
    '暴雨砸在挡风玻璃上，仪表盘泛着冷光。',
    '“前方三百米右转，进入半间古屋路段。”车载导航电子女声响起。',
    '“破车机，回家这条路闭着眼都能开。”宋怀昭嗤笑一声。',
    '他顺手把导航点成静音。',
  ].join('\n');

  const { workId, episodeId } = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '半间古屋-归属回放', defaultMode: 'adapt' },
    mode: 'adapt',
    manuscriptText: manuscript,
  });
  const prep = await episodes.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, () => {});
  assert.equal(prep.state, 'succeeded', JSON.stringify(prep));

  const detail = await episodes.get(workId, episodeId);
  const nameById = new Map(detail.work.characters.map((c) => [c.id, c.name]));
  assert.deepEqual(
    detail.lines.map((l) => nameById.get(l.characterId)),
    ['旁白', '导航电子女声', '宋怀昭', '旁白']
  );
  assert.equal(detail.soundCues.length, 1);
  assert.equal(detail.soundCues[0].label, '按键点静音清脆轻响');
  // P0-03 取原稿引语之后的声源，不能把“导航”一词所在的动作叙述也当成播报。
  const [, nav, driver] = detail.lines;
  assert.equal(detail.speakerReview.lines[1].level, 'clear');
  assert.equal(detail.speakerReview.lines[3].level, 'clear');
  await episodes.updateLine({ workId, episodeId, baseScriptRev: 1, lineId: nav.id, characterId: driver.characterId });
  const swapped = await episodes.updateLine({
    workId,
    episodeId,
    baseScriptRev: 2,
    lineId: driver.id,
    characterId: nav.characterId,
  });
  assert.equal(swapped.speakerReview.lines[1].suggestedId, nav.characterId);
  assert.equal(swapped.speakerReview.lines[2].suggestedId, driver.characterId);
  replay.assertConsumed();
});

it('R4 回放-4：旁白声音设计与角色声音设计 AI 提示词整理（支持草稿与正式角色）', async (t) => {
  const replay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'voice-design') });
  t.after(() => replay.close());
  const { db, settings, providerId } = await setupEnv(t, replay.baseUrl);
  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '声音设计回放剧' });
  const agent = new AgentService(db, settings, createInProcessAgentWorker());
  t.after(() => agent.dispose());

  // 1) 正式旁白角色声音设计
  const narratorRes = await agent.run(
    {
      kind: 'voice_prompt',
      operationId: randomUUID(),
      providerId,
      model: 'replay-v1',
      effort: null,
      name: '声音设计回放剧 · 旁白',
      gender: 'male',
      age: 'middle',
      preview: '雨点敲在窗沿，屋里安静得能听见秒针走动。',
      draft: '沉稳悬疑旁白',
      request: '更有厚重胸腔共鸣，句尾利落不拖音',
      character: { workId: work.id, id: 'narrator' },
    },
    () => {}
  );
  assert.equal(narratorRes.state, 'succeeded');
  assert.match(narratorRes.text, /中年男声/);

  // 2) 未入库草稿角色声音设计
  const charRes = await agent.run(
    {
      kind: 'voice_prompt',
      operationId: randomUUID(),
      providerId,
      model: 'replay-v1',
      effort: null,
      name: '宋怀昭',
      gender: 'male',
      age: 'young',
      preview: '破车机，回家这条路闭着眼都能开。',
      draft: '',
      request: '干脆克制一点的青年男声',
      roleDraft: {
        workId: work.id,
        title: '声音设计回放剧',
        profile: '冷静法医',
        evidence: '破车机，回家这条路闭着眼都能开。',
        outline: '',
      },
    },
    () => {}
  );
  assert.equal(charRes.state, 'succeeded');
  assert.match(charRes.text, /青年男声/);
  replay.assertConsumed();
});

it('R4 回放-5：剧本分段、演播指导、音效匹配与导演台讨论/局部提案（含 {{fromRequest}} 动态匹配）', async (t) => {
  // 剧本准备（indexed_script）
  const planReplay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'episode-plan-indexed') });
  t.after(() => planReplay.close());
  const { db, settings } = await setupEnv(t, planReplay.baseUrl);
  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessAgentWorker() });

  const scriptText = [
    '旁白：门外忽然响了两下。',
    '林夏：你不是说今晚没人来吗？',
    '周远：我以为雨这么大他不会出门。',
    '旁白：客厅里的挂钟恰好停摆。',
  ].join('\n');

  const { workId, episodeId } = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '停摆的钟-回放', defaultMode: 'script' },
    mode: 'script',
    manuscriptText: scriptText,
  });
  const prep = await episodes.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, () => {});
  assert.equal(prep.state, 'succeeded', JSON.stringify(prep));
  planReplay.assertConsumed();

  const detail = await episodes.get(workId, episodeId);
  assert.equal(detail.segments.length, 2);
  assert.equal(detail.soundCues.length, 1);

  // 切换为导演台回放服务（先讨论 mode=discuss，再提局部提案 mode=propose + soundChanges）
  const dirReplay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'director-chat') });
  t.after(() => dirReplay.close());
  const dirSnap = await settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '导演回放模型',
    fields: {
      model: 'replay-director',
      baseUrl: dirReplay.baseUrl,
      apiKey: 'sk-offline-replay-no-cost',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });
  const dirProviderId = dirSnap.models.find((m) => m.label === '导演回放模型').id;
  const line1Id = detail.lines[0].id;
  const line2Id = detail.lines[1].id;

  const discussOnly = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId,
      episodeId,
      baseScriptRev: detail.episode.scriptRev,
      request: '先帮我分析一下第 2 句节奏，先不要改剧本。',
      selectedLineIds: [line1Id, line2Id],
      providerId: dirProviderId,
    },
    () => {}
  );
  assert.equal(discussOnly.state, 'succeeded');
  assert.equal(discussOnly.proposal, null);

  const proposeRes = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId,
      episodeId,
      baseScriptRev: detail.episode.scriptRev,
      request: '把第 2 句压紧一点，再把敲门声调轻到 -6dB。',
      selectedLineIds: [line1Id, line2Id],
      providerId: dirProviderId,
    },
    () => {}
  );
  assert.equal(proposeRes.state, 'succeeded');
  assert.ok(proposeRes.proposal);
  assert.deepEqual(proposeRes.proposal.affectedLineIds, [line2Id]);
  assert.equal(proposeRes.proposal.soundChanges.length, 1);
  assert.equal(proposeRes.proposal.soundChanges[0].gainDb, -6);
  dirReplay.assertConsumed();
});

it('R4 回放-6：模型输出截断(override truncate)自动拆段续跑，以及 429 限流与挂起确定性取消', async (t) => {
  // 1) override.json 注入第 0 次调用截断 -> 自动细分两段并续跑成功
  const truncReplay = await startLlmReplayServer({ fixtureDir: path.join(FIXTURES_DIR, 'episode-plan-truncate') });
  t.after(() => truncReplay.close());
  const { db, settings } = await setupEnv(t, truncReplay.baseUrl);
  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessAgentWorker() });

  const longPara1 = '午夜雨点敲打古宅窗棂，屋檐积水顺着青石板缓缓滑落，林夏举着手电照亮门廊。'.repeat(4);
  const longPara2 = '门锁发出一声沉闷回响，周远站在阴影里迟疑片刻，终于伸手推开了厚重木门。'.repeat(4);
  const { workId, episodeId } = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '截断自动拆段回放', defaultMode: 'faithful' },
    mode: 'faithful',
    manuscriptText: `${longPara1}\n\n${longPara2}`,
  });
  const prep = await episodes.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, () => {});
  assert.equal(prep.state, 'succeeded', JSON.stringify(prep));
  assert.equal(truncReplay.requests.length, 3);
  truncReplay.assertConsumed();
  const steps = db
    .prepare("SELECT step_no,context_meta_json FROM ai_steps WHERE kind='model' AND phase='plan' ORDER BY step_no")
    .all();
  const metadata = steps.map((s) => JSON.parse(s.context_meta_json));
  assert.equal(metadata[0].usage.outputLimit, true);
  assert.equal(metadata[1].retryOfStep, steps[0].step_no);
  assert.equal(metadata[2].retryOfStep, undefined);
  assert.ok(metadata[1].usage.visibleChars > 0);
  assert.equal(metadata[1].usage.reasoningTokens, null);
  const report = await episodes.readDirectorReport({ workId, episodeId });
  assert.match(report, /模型输出达上限/);
  assert.match(report, /超限重做，原步骤/);
  assert.match(report, /推理 token 未报告/);
  assert.match(report, /可见正文 \d+ 字符/);

  // 2) 429 限流暂停 + hang 确定性停止
  let resolveHangReady;
  const hangReady = new Promise((r) => {
    resolveHangReady = r;
  });
  const errReplay = await startLlmReplayServer({
    fixtureDir: path.join(FIXTURES_DIR, 'error-and-hang'),
    onHangReady: () => resolveHangReady(),
  });
  t.after(() => errReplay.close());
  const errSnap = await settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '异常回放模型',
    fields: {
      model: 'replay-err',
      baseUrl: errReplay.baseUrl,
      apiKey: 'sk-offline-replay-no-cost',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });
  const errProviderId = errSnap.models.find((m) => m.label === '异常回放模型').id;
  await settings.apply({ type: 'activateModel', id: errProviderId });

  const { workId: w2, episodeId: e2 } = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '异常回放剧', defaultMode: 'faithful' },
    mode: 'faithful',
    manuscriptText: '夜色沉下来，门外传来了轻微的脚步声。',
  });
  const op1 = randomUUID();
  const limitRes = await episodes.prepare(
    { compactPlan: false, workId: w2, episodeId: e2, operationId: op1 },
    () => {}
  );
  assert.equal(limitRes.state, 'paused');
  assert.equal(limitRes.reason, 'LIMIT');

  // 挂起测试：待服务端进入 hang 后用户主动点击停止，立即取消
  const op2 = randomUUID();
  const hangPromise = episodes.prepare({ compactPlan: false, workId: w2, episodeId: e2, operationId: op2 }, () => {});
  await hangReady;
  assert.equal(episodes.stopPrepare({ workId: w2, episodeId: e2, operationId: op2 }), true);
  const stopRes = await hangPromise;
  assert.equal(stopRes.state, 'paused');
  assert.equal(stopRes.reason, 'STOP');
  errReplay.assertConsumed();
});
