import { seedLegacyVoice } from '../legacy-voice.mjs';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { createWorksService } = require('../../dist/modules/works/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { executeTask } = require('../../dist/agent/runtime/execute.js');
const { commandSchema } = require('../../dist/agent/runtime/protocol.js');

// 模拟已有绑定后来失去参考授权，生产入口禁止新增此类绑定。
const seedUnavailable = (db, workId, characterId, voiceId) => {
  seedLegacyVoice(db, voiceId);
  db.prepare('UPDATE characters SET voice_id=? WHERE work_id=? AND id=?').run(voiceId, workId, characterId);
};

const SHORT_SCRIPT = [
  '旁白：门外响了两下。屋里的人忽然都不说话了。',
  '林夏：你不是说，他今晚不回来吗？',
  '周远：我……我说的是明晚。',
  '林夏：那你躲什么？',
  '周远：我没躲，我在找拖鞋。',
].join('\n');

const plainCodec = {
  encrypt: async (value) => Buffer.from(value, 'utf8'),
  decrypt: async (value) => Buffer.from(value).toString('utf8'),
};

/**
 * 在同进程模拟 Electron UtilityProcess 信道，复用真实 executeTask（Vercel AI SDK Core + 本地 HTTP SSE），
 * 零外部联网且完整走通协议、预算、用量回执与取消信号。
 */
const createInProcessWorkerLauncher = () => () => {
  const emitter = new EventEmitter();
  const controller = new AbortController();
  return {
    on(event, listener) {
      emitter.on(event, listener);
    },
    once(event, listener) {
      emitter.once(event, listener);
    },
    kill() {
      controller.abort();
      queueMicrotask(() => emitter.emit('exit', 0));
      return true;
    },
    postMessage(data) {
      const parsed = commandSchema.safeParse(data);
      if (!parsed.success) {
        queueMicrotask(() => emitter.emit('message', { type: 'error', code: 'INVALID_OUTPUT' }));
        return;
      }
      const cmd = parsed.data;
      if (cmd.type === 'stop') {
        controller.abort();
        return;
      }
      if (cmd.type !== 'start') return;
      void executeTask(
        cmd,
        controller.signal,
        (event) => queueMicrotask(() => emitter.emit('message', event)),
        async () => ''
      ).catch(() => queueMicrotask(() => emitter.emit('message', { type: 'error', code: 'NETWORK' })));
    },
  };
};

const setupMockLlmServer = async (t, handler) => {
  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = await handler(body, req.headers);
      if (reply.status && reply.status !== 200) {
        res.writeHead(reply.status, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(reply.body ?? { error: 'mock error' }));
        return;
      }
      const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'x-request-id': 'req-s73-mock',
      });
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-s73',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }],
        })}\n\n`
      );
      res.write(
        `data: ${JSON.stringify({
          id: 'chatcmpl-s73',
          object: 'chat.completion.chunk',
          choices: [{ index: 0, delta: {}, finish_reason: reply.cutOff ? 'length' : 'stop' }],
          usage: { prompt_tokens: 120, completion_tokens: 240, total_tokens: 360 },
        })}\n\n`
      );
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}/v1`;
};

const setupDb = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-s73-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const open = () => {
    initializeDatabase(dir);
    const db = getDatabase();
    db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(dir);
    return db;
  };
  return { dir, open };
};

it('S7.3 单集原稿入库、缺模型保留原稿、五步准备、开篇补档不覆盖已有档案与续集沿用阵容', async (t) => {
  const { open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);

  let llmCalls = 0;
  const baseUrl = await setupMockLlmServer(t, (body) => {
    llmCalls += 1;
    const userMsg = JSON.parse(body.messages[body.messages.length - 1].content);
    if (userMsg.episodeNumber === 1) {
      return {
        openingOutline: '## 开篇\n门外响起两下敲门声，林夏追问周远为何躲藏。',
        directorIntro: '旁白开场制造门外突响的悬念，随后四人短句紧咬推进。',
        scenes: [
          {
            id: 's1',
            listener: '紧邻屋内的林夏与周远',
            context: '深夜旧宅突闻敲门声',
            turningPoint: '林夏拆穿周远的慌乱借口',
            direction: '整体压低声量，对白紧凑自然接话',
            notes: ['第 2 句林夏略带急促压低发问', '第 3 句周远明显卡壳后急忙找补'],
          },
        ],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            body: '门外响了两下。屋里的人忽然都不说话了。',
            sourceRelation: 'quote',
            sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
            direction: '语速偏慢压低声线，在“忽然”前微停半拍',
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            body: '你不是说，他今晚不回来吗？',
            sourceRelation: 'quote',
            sourceQuote: '你不是说，他今晚不回来吗？',
            direction: '压低声音追问，重音落在“今晚”，尾音略紧',
            listeners: ['周远'],
            trigger: { kind: 'line', targetLineId: 'L01' },
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '周远',
            body: '我……我说的是明晚。',
            sourceRelation: 'quote',
            sourceQuote: '我……我说的是明晚。',
            direction: '开头发紧卡壳半拍，后半句急着圆场声线收虚',
            listeners: ['林夏'],
            trigger: { kind: 'line', targetLineId: 'L02' },
          },
          {
            id: 'L04',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            body: '那你躲什么？',
            sourceRelation: 'quote',
            sourceQuote: '那你躲什么？',
            direction: '紧接他话尾反问，语气带着不信与逼问',
            listeners: ['周远'],
            trigger: { kind: 'line', targetLineId: 'L03' },
          },
          {
            id: 'L05',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '周远',
            body: '我没躲，我在找拖鞋。',
            sourceRelation: 'quote',
            sourceQuote: '我没躲，我在找拖鞋。',
            direction: '强装镇定嘴硬辩解，说到“拖鞋”略显心虚',
            listeners: ['林夏'],
            trigger: { kind: 'line', targetLineId: 'L04' },
          },
        ],
        segments: [
          { id: 'seg1', lineIds: ['L01'], reason: '旁白开场铺垫' },
          { id: 'seg2', lineIds: ['L02', 'L03', 'L04', 'L05'], reason: '四人紧咬追问与辩解需连录' },
        ],
        soundCues: [
          {
            id: 'cue1',
            kind: 'sfx',
            label: '木门轻敲两下',
            startLineId: 'L01',
            anchorKind: 'end',
            waitBeforeLineId: 'L02',
            playMode: 'once',
          },
          {
            id: 'cue2',
            kind: 'bgm',
            label: '低弦悬疑铺底',
            startLineId: 'L02',
            endLineId: 'L05',
            playMode: 'loop',
          },
        ],
      };
    }

    // 第 2 集：刻意返回不同的 openingOutline，验证已有确认档案绝不被覆盖
    return {
      openingOutline: '## 不应覆盖的草稿\n这是一份不应覆盖已有档案的内容。',
      directorIntro: '第 2 集延续紧张氛围。',
      scenes: [{ id: 's2', direction: '门开了之后气氛瞬间凝滞' }],
      lines: [
        {
          id: 'L01',
          sceneId: 's2',
          speakerType: 'narrator',
          speakerName: '旁白',
          body: '门轴发出一声轻响。',
          sourceRelation: 'quote',
          sourceQuote: '门轴发出一声轻响。',
          direction: '低声贴近耳畔讲述，放慢语速拉长尾韵',
        },
        {
          id: 'L02',
          sceneId: 's2',
          speakerType: 'character',
          speakerName: '林夏',
          body: '门外没人。',
          sourceRelation: 'quote',
          sourceQuote: '门外没人。',
          direction: '屏住气息轻声说出，带着微不可察的错愕',
          listeners: ['周远'],
          trigger: { kind: 'line', targetLineId: 'L01' },
        },
      ],
      segments: [{ id: 'seg1', lineIds: ['L01', 'L02'], reason: '承接开门与反应' }],
      soundCues: [],
    };
  });

  const episodes = createEpisodesService(db, settings, {
    launchWorker: createInProcessWorkerLauncher(),
  });

  // 1. 创建新作品并提交第 1 集原稿（跳过角色页），验证幂等性
  const opId = randomUUID();
  const created = await episodes.createSingle({
    operationId: opId,
    work: { speechEngine: 'qwen', title: '停摆的钟', author: '幕声', defaultMode: 'script' },
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText: SHORT_SCRIPT,
  });
  const repeated = await episodes.createSingle({
    operationId: opId,
    work: { speechEngine: 'qwen', title: '停摆的钟', author: '幕声', defaultMode: 'script' },
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText: SHORT_SCRIPT,
  });
  assert.equal(repeated.workId, created.workId);
  assert.equal(repeated.episodeId, created.episodeId);

  // 2. 未配置模型时尝试准备：必须暂停提示 CONFIG 且完整保留原稿，零模型调用
  const noModelResult = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
    () => {}
  );
  assert.equal(noModelResult.state, 'paused');
  assert.equal(noModelResult.reason, 'CONFIG');
  assert.equal(llmCalls, 0);
  const beforeDetail = await episodes.get(created.workId, created.episodeId);
  assert.equal(beforeDetail?.episode.manuscriptBody, SHORT_SCRIPT);
  assert.equal(beforeDetail?.episode.scriptRev, null);

  // 3. 配置隔离本地模型后执行五步准备
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'S73本地模型',
    fields: {
      model: 'mock-director-v1',
      baseUrl,
      apiKey: 'sk-local-s73',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });

  const seenPhases = [];
  const prepResult = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
    (event) => {
      if (seenPhases[seenPhases.length - 1] !== event.phase) seenPhases.push(event.phase);
    }
  );
  assert.equal(prepResult.state, 'succeeded');
  assert.equal(prepResult.scriptRev, 1);
  assert.deepEqual(seenPhases, ['plan', 'attribute', 'voices', 'direction', 'sound']);
  assert.equal(llmCalls, 1);

  const detail1 = await episodes.get(created.workId, created.episodeId);
  const report = await episodes.readDirectorReport({ workId: created.workId, episodeId: created.episodeId });
  assert.match(report, /episode-plan@2\.1\.0/);
  assert.match(report, /演法（AI 初稿）/);
  assert.match(report, /原稿 门外响了两下/);
  assert.match(report, /暂无请求记录/);
  assert.equal(detail1?.episode.manuscriptBody, SHORT_SCRIPT);
  assert.equal(detail1?.episode.scriptRev, 1);
  assert.equal(detail1?.lines.length, 5);
  assert.equal(detail1?.lines[0].characterId, 'narrator');
  assert.equal(detail1?.lines[0].body, '门外响了两下。屋里的人忽然都不说话了。');
  assert.equal(detail1?.work.characters.length, 3); // 旁白 + 林夏 + 周远
  assert.equal(
    detail1?.work.characters.every((c) => c.voiceId === null),
    true
  );
  assert.equal(detail1?.soundCues.length, 2);
  assert.equal(detail1?.segments.length, 2);
  assert.equal(detail1?.work.bookRev, 1);
  assert.match(detail1?.work.outlineMd ?? '', /门外响起两下敲门声/);

  // 4. 已有剧本时再次调用 prepare（重开继续制作）：直接恢复已有版本，绝不再次调用模型（D1）
  const resumeExisting = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
    () => {}
  );
  assert.equal(resumeExisting.state, 'succeeded');
  assert.equal(resumeExisting.scriptRev, 1);
  assert.equal(llmCalls, 1);

  // 5. 补第 2 集：沿用已有阵容、不覆盖已有故事档案，最近创作指向第 2 集
  await new Promise((resolve) => setTimeout(resolve, 15));
  const ep2 = await episodes.createSingle({
    workId: created.workId,
    episodeTitle: '门外无人',
    mode: 'script',
    manuscriptText: '旁白：门轴发出一声轻响。\n林夏：门外没人。',
  });
  assert.equal(ep2.episodeNumber, 2);

  const prep2 = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: created.workId, episodeId: ep2.episodeId },
    () => {}
  );
  assert.equal(prep2.state, 'succeeded');
  assert.equal(llmCalls, 2);

  const detail2 = await episodes.get(created.workId, ep2.episodeId);
  assert.equal(detail2?.work.characters.length, 3); // 复用了已有林夏和旁白，未重复新建
  assert.equal(detail2?.work.bookRev, 1);
  assert.match(detail2?.work.outlineMd ?? '', /门外响起两下敲门声/); // 未被第 2 集覆盖

  const workList = await works.list();
  assert.equal(workList.length, 1);
  assert.equal(workList[0].lastEditedEpisodeId, ep2.episodeId);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.3 注入整场缺失与中途中断拦截发布、保留断点并单独重试补齐', async (t) => {
  const { open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);

  const longText = [
    '旁白：第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着，木地板微微回潮，时钟的指针仍停在七年前那个深夜。',
    '林夏：刚才楼上的声音你也听见了吧？这间老宅已经空了好几年，不可能无缘无故传出这种响动。',
    '周远：别多想，可能是风把木窗吹响了，先把茶喝完早点收拾东西离开这里吧。',
    '',
    '旁白：第二场门廊突然传来清晰的脚步声，由远及近停在门口，紧接着传来两声不轻不重的木门敲击。',
    '林夏：这回总不是风声了吧？你刚才的眼神就不对劲，你到底瞒着我什么事？',
    '周远：先别开门，让我先把这封信收起来再跟你解释，千万别让外面的人看见灯亮着。',
  ].join('\n');

  let chunk1Attempt = 0;
  let chunk0Calls = 0;
  const baseUrl = await setupMockLlmServer(t, (body) => {
    const userMsg = JSON.parse(body.messages[body.messages.length - 1].content);
    if (userMsg.chunkIndex === 0) {
      chunk0Calls += 1;
      return {
        directorIntro: '第一场铺陈雨夜悬疑。',
        scenes: [{ id: 's1', direction: '压低声线试探' }],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            body: '第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着，木地板微微回潮，时钟的指针仍停在七年前那个深夜。',
            sourceRelation: 'quote',
            sourceQuote:
              '第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着，木地板微微回潮，时钟的指针仍停在七年前那个深夜。',
            direction: '低缓叙述，带出潮湿安静的雨夜空间感',
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            body: '刚才楼上的声音你也听见了吧？这间老宅已经空了好几年，不可能无缘无故传出这种响动。',
            sourceRelation: 'quote',
            sourceQuote: '刚才楼上的声音你也听见了吧？这间老宅已经空了好几年，不可能无缘无故传出这种响动。',
            direction: '压低声音探询，尾音微紧',
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '周远',
            body: '别多想，可能是风把木窗吹响了，先把茶喝完早点收拾东西离开这里吧。',
            sourceRelation: 'quote',
            sourceQuote: '别多想，可能是风把木窗吹响了，先把茶喝完早点收拾东西离开这里吧。',
            direction: '刻意放平语气掩饰，在“风”字略微停顿',
          },
        ],
        segments: [{ id: 'seg1', lineIds: ['L01', 'L02', 'L03'], reason: '第一场连续铺垫' }],
        soundCues: [],
      };
    }

    chunk1Attempt += 1;
    // 第 1 次故意漏掉整场后半段（只返回 1 句），触发 INCOMPLETE_COVERAGE 拦截
    if (chunk1Attempt === 1) {
      return {
        scenes: [{ id: 's2', direction: '只返回残缺一句' }],
        lines: [
          {
            id: 'L01',
            sceneId: 's2',
            speakerType: 'narrator',
            body: '第二场门廊突然传来清晰的脚步声。',
            sourceRelation: 'quote',
            sourceQuote: '第二场门廊突然传来清晰的脚步声',
            direction: '低缓叙述',
          },
        ],
        segments: [],
        soundCues: [],
      };
    }
    // 第 2 次故意返回 429 中断
    if (chunk1Attempt === 2) {
      return { status: 429, body: { error: 'rate limit' } };
    }
    // 第 3 次补全第二场全部台词
    return {
      directorIntro: '第二场脚步声迫近，冲突升级。',
      scenes: [{ id: 's2', direction: '节奏收紧，呼吸加快' }],
      lines: [
        {
          id: 'L01',
          sceneId: 's2',
          speakerType: 'narrator',
          body: '第二场门廊突然传来清晰的脚步声，由远及近停在门口，紧接着传来两声不轻不重的木门敲击。',
          sourceRelation: 'quote',
          sourceQuote: '第二场门廊突然传来清晰的脚步声，由远及近停在门口，紧接着传来两声不轻不重的木门敲击。',
          direction: '放慢语速刻意停顿，凸显脚步停在门外的压迫感',
        },
        {
          id: 'L02',
          sceneId: 's2',
          speakerType: 'character',
          speakerName: '林夏',
          body: '这回总不是风声了吧？你刚才的眼神就不对劲，你到底瞒着我什么事？',
          sourceRelation: 'quote',
          sourceQuote: '这回总不是风声了吧？你刚才的眼神就不对劲，你到底瞒着我什么事？',
          direction: '语气骤然收紧连续追问，重音落在“到底”',
        },
        {
          id: 'L03',
          sceneId: 's2',
          speakerType: 'character',
          speakerName: '周远',
          body: '先别开门，让我先把这封信收起来再跟你解释，千万别让外面的人看见灯亮着。',
          sourceRelation: 'quote',
          sourceQuote: '先别开门，让我先把这封信收起来再跟你解释，千万别让外面的人看见灯亮着。',
          direction: '立刻压声急促拦住，后半句语速加快略显慌乱',
        },
      ],
      segments: [{ id: 'seg2', lineIds: ['L01', 'L02', 'L03'], reason: '第二场追问与阻拦连录' }],
      soundCues: [],
    };
  });

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '分块测试模型',
    fields: { model: 'mock-chunk', baseUrl, apiKey: 'sk-chunk', proxyMode: 'direct', customProxyUrl: '' },
  });

  // 设定较小 maxChunkChars=200 使两场切为 2 个分块，精确测试断点与整场缺失拦截
  const episodes = createEpisodesService(db, settings, {
    launchWorker: createInProcessWorkerLauncher(),
    maxChunkChars: 200,
  });

  const created = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '两场测试剧', defaultMode: 'script' },
    mode: 'script',
    manuscriptText: longText,
  });

  const runOp = randomUUID();
  // 第 1 次尝试：chunk-0 通过并存断点，chunk-1 因漏场被拦截，绝不发布残缺剧本
  const firstTry = await episodes.prepare(
    { compactPlan: false, operationId: runOp, workId: created.workId, episodeId: created.episodeId },
    () => {}
  );
  assert.equal(firstTry.state, 'paused');
  assert.equal(firstTry.reason, 'INCOMPLETE_COVERAGE');
  assert.equal(firstTry.completedChunks, 1);
  assert.equal(firstTry.totalChunks, 2);
  assert.equal(chunk0Calls, 1);

  const midDetail = await episodes.get(created.workId, created.episodeId);
  assert.equal(midDetail?.episode.scriptRev, null);
  assert.equal(midDetail?.pendingPrepareRun?.state, 'paused');
  assert.equal(midDetail?.pendingPrepareRun?.completedChunks, 1);

  // 第 2 次重试：复用 chunk-0 断点，chunk-1 遇到 429 中断后保持 paused
  const secondTry = await episodes.prepare(
    {
      compactPlan: false,
      operationId: runOp,
      workId: created.workId,
      episodeId: created.episodeId,
      resumeAttempt: firstTry.attempt,
    },
    () => {}
  );
  assert.equal(secondTry.state, 'paused');
  assert.equal(secondTry.reason, 'LIMIT');
  assert.equal(chunk0Calls, 1); // 证明 chunk-0 未重复调用！

  // 第 3 次重试：仅补 chunk-1，完整发布 6 句剧本
  const thirdTry = await episodes.prepare(
    {
      compactPlan: false,
      operationId: runOp,
      workId: created.workId,
      episodeId: created.episodeId,
      resumeAttempt: secondTry.attempt,
    },
    () => {}
  );
  assert.equal(thirdTry.state, 'succeeded');
  assert.equal(thirdTry.scriptRev, 1);
  assert.equal(chunk0Calls, 1);

  const finalDetail = await episodes.get(created.workId, created.episodeId);
  assert.equal(finalDetail?.lines.length, 6);
  assert.equal(finalDetail?.pendingPrepareRun, null);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.3 导演台就地修改归属/新建角色/批量归属/补指导、未出场角色不拦复检与关库重开持久化', async (t) => {
  const { open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);

  const baseUrl = await setupMockLlmServer(t, () => ({
    directorIntro: '包含两处待确认说话人与一处缺演播指导用于核对。',
    scenes: [{ id: 's1', direction: '书房对话' }],
    lines: [
      {
        id: 'L01',
        sceneId: 's1',
        speakerType: 'narrator',
        body: '书房的门半掩着。',
        sourceRelation: 'quote',
        sourceQuote: '书房的门半掩着。',
        direction: '平稳低声交代环境，句尾略收',
      },
      {
        id: 'L02',
        sceneId: 's1',
        speakerType: 'character',
        ambiguous: true,
        unresolvedName: '来客',
        attributionEvidence: '原稿未直接写出名字',
        body: '东西带来了吗？',
        sourceRelation: 'quote',
        sourceQuote: '东西带来了吗？',
        direction: '声音压低试探，放慢吐字',
      },
      {
        id: 'L03',
        sceneId: 's1',
        speakerType: 'character',
        ambiguous: true,
        unresolvedName: '来客',
        attributionEvidence: '同上一句来客连续发问',
        body: '别让我等太久。',
        sourceRelation: 'quote',
        sourceQuote: '别让我等太久。',
        direction: null,
      },
    ],
    segments: [{ id: 'seg1', lineIds: ['L01', 'L02', 'L03'], reason: '同一场开篇' }],
    soundCues: [],
  }));

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '核对测试模型',
    fields: { model: 'mock-check', baseUrl, apiKey: 'sk-check', proxyMode: 'direct', customProxyUrl: '' },
  });

  const episodes = createEpisodesService(db, settings, {
    launchWorker: createInProcessWorkerLauncher(),
  });

  // 先建空作品并额外添加一个“未出场角色”（未绑音色），验证其不阻塞本集复检
  const work = await works.create({ speechEngine: 'qwen', title: '书房密谈' });
  await works.saveCharacter({ workId: work.id, name: '未出场角色', roleType: 'supporting' });

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '来客',
    mode: 'script',
    manuscriptText: '书房的门半掩着。\n东西带来了吗？\n别让我等太久。',
  });

  const prep = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
    () => {}
  );
  assert.equal(prep.state, 'succeeded');

  // 初始复检：拦截且 voiceRequests === 0，未出场角色绝不计入缺声
  const check1 = await episodes.precheckGenerate(work.id, ep.episodeId);
  assert.equal(check1.ok, false);
  assert.equal(check1.voiceRequests, 0);
  assert.equal(
    check1.issues.some((i) => i.message.includes('未出场角色')),
    false
  );

  // 原位新建角色「老管家」并归属给 L02 -> 发布 script_rev=2
  const d1 = await episodes.get(work.id, ep.episodeId);
  const d2 = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 1,
    lineId: d1.lines[1].id,
    newCharacterName: '老管家',
  });
  assert.equal(d2.episode.scriptRev, 2);
  const butler = d2.work.characters.find((c) => c.name === '老管家');
  assert.ok(butler);
  assert.equal(d2.lines[1].characterId, butler.id);

  // 批量把同署名待确认 L03 指给「老管家」（不写全局别名表）-> 发布 script_rev=3
  const d3 = await episodes.batchAssignSpeaker({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 2,
    lineIds: [d2.lines[2].id],
    characterId: butler.id,
  });
  assert.equal(d3.episode.scriptRev, 3);
  assert.equal(d3.lines[2].characterId, butler.id);
  assert.equal(db.prepare('SELECT count(*) AS n FROM character_aliases WHERE work_id = ?').get(work.id).n, 0);

  // 补齐 L03 演播指导 -> 发布 script_rev=4，并记入 manual_fields
  const d4 = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 3,
    lineId: d3.lines[2].id,
    direction: '收紧尾音，带一点催促和压迫感',
  });
  assert.equal(d4.episode.scriptRev, 4);
  assert.deepEqual(d4.lines[2].manualFields, ['speaker', 'direction']);

  // 只为本集实际发声的旁白和老管家绑定内置音色，未获参考授权的声音必须在复检时提示，未出场角色不受影响
  seedUnavailable(db, work.id, 'narrator', 'xunanchuan_v3.1');
  seedUnavailable(db, work.id, butler.id, 'longanlingxin_v3.1');

  const checkFinal = await episodes.precheckGenerate(work.id, ep.episodeId);
  assert.equal(checkFinal.ok, false);
  assert.equal(checkFinal.voiceRequests, 0);
  assert.deepEqual(new Set(checkFinal.issues.map((i) => i.characterId)), new Set(['narrator', butler.id]));
  assert.ok(checkFinal.issues.every((i) => i.kind === 'unavailable'));

  // 关库重开后校验所有剧本版本、手改指导与绑定完整持久化
  closeDatabase();
  const reopened = open();
  const reopenedEpisodes = createEpisodesService(reopened, new SettingsService(reopened, plainCodec), {
    launchWorker: createInProcessWorkerLauncher(),
  });
  const persisted = await reopenedEpisodes.get(work.id, ep.episodeId);
  assert.equal(persisted?.episode.scriptRev, 4);
  assert.equal(persisted?.lines[2].direction, '收紧尾音，带一点催促和压迫感');
  assert.deepEqual(persisted?.lines[2].manualFields, ['speaker', 'direction']);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.4 与 AI 导演讨论不改稿、停止保护、越界拦截、手改冲突警示、采纳与撤销及防旧提案覆盖', async (t) => {
  const { open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);

  let mode = 'prepare';
  let slowHold = null;
  const baseUrl = await setupMockLlmServer(t, async (body) => {
    const userText = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    const ctx = JSON.parse(userText);

    if (ctx.manuscriptChunk) {
      return {
        openingOutline: '# 《停摆的钟》\n- 午夜对峙。',
        directorIntro: '紧张克制。',
        scenes: [{ id: 's1', direction: '低声压迫' }],
        lines: [
          {
            id: 'L01',
            sceneId: 's1',
            speakerType: 'narrator',
            speakerName: '旁白',
            body: '门外响了两下。屋里的人忽然都不说话了。',
            sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
            direction: '声音放低，说完“忽然”停半拍',
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            body: '你不是说，他今晚不回来吗？',
            sourceQuote: '你不是说，他今晚不回来吗？',
            direction: '压低声线质问，语速微快',
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '周远',
            body: '我……我说的是明晚。',
            sourceQuote: '我……我说的是明晚。',
            direction: '语塞一下再辩解，尾音略虚',
          },
        ],
        segments: [{ id: 'seg1', lineIds: ['L01', 'L02', 'L03'], reason: '连续问答' }],
        soundCues: [
          { id: 'cue1', kind: 'sfx', label: '敲门', startLineId: 'L01' },
          { id: 'cue2', kind: 'bgm', label: '低弦', startLineId: 'L01', endLineId: 'L03', playMode: 'loop' },
        ],
      };
    }

    if (ctx.authorRequest === '去掉配乐，保留敲门声') {
      const cue = ctx.soundCues.find((c) => c.kind === 'bgm');
      return {
        mode: 'propose',
        reply: '只移除低弦。',
        proposal: { reason: '留白', soundChanges: [{ cueId: cue.cueId, remove: true }] },
      };
    }

    if (mode === 'discuss') {
      return {
        mode: 'discuss',
        reply: '周远在这里停顿，是因为他明知发条已经被拆，却不想当场露馅。',
        proposal: null,
      };
    }

    if (mode === 'slow') {
      await new Promise((resolve) => {
        slowHold = resolve;
      });
      return {
        mode: 'discuss',
        reply: '迟到的回复',
        proposal: null,
      };
    }

    // propose：故意包含一条越界改动（L01）与一条命中目标手改句的改动（L03）
    const l1 = ctx.lines[0].id;
    const l3 = ctx.lines[2].id;
    return {
      mode: 'propose',
      reply: '已按你的要求只收紧周远的接话节奏，并在覆盖手改指导前提醒。',
      proposal: {
        reason: '让周远听起来像差点说漏嘴，而不是在敷衍',
        warning: null,
        changes: [
          { lineId: l1, direction: '故意越出选区的旁白改法' },
          { lineId: l3, direction: '先抢半拍脱口而出，说到“明晚”立刻压低收声' },
        ],
      },
    };
  });

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '导演测试模型',
    fields: { model: 'director-mock', baseUrl, apiKey: 'sk-director', proxyMode: 'direct', customProxyUrl: '' },
  });

  const episodes = createEpisodesService(db, settings, {
    launchWorker: createInProcessWorkerLauncher(),
  });

  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '午夜来客',
    mode: 'script',
    manuscriptText:
      '旁白：门外响了两下。屋里的人忽然都不说话了。\n林夏：你不是说，他今晚不回来吗？\n周远：我……我说的是明晚。',
  });
  const prep = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
    () => {}
  );
  assert.equal(prep.state, 'succeeded');

  // 作者先手改 L03，写入 manual_fields=['direction'] -> script_rev = 2
  const d1 = await episodes.get(work.id, ep.episodeId);
  const l2Id = d1.lines[1].id;
  const l3Id = d1.lines[2].id;
  const d2 = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 1,
    lineId: l3Id,
    direction: '作者原手改指导：稍显心虚地低头解释',
  });
  assert.equal(d2.episode.scriptRev, 2);
  const workUpdatedBeforeDiscuss = db.prepare('SELECT updated_at FROM works WHERE id = ?').get(work.id).updated_at;

  // 1. 纯讨论：只落 conversation，绝不改 script_rev，也不刷新 works.updated_at
  mode = 'discuss';
  const staleSelection = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      request: '只调整选中句',
      selectedLineIds: ['removed-line'],
    },
    () => {}
  );
  assert.equal(staleSelection.state, 'stale');
  const rDiscuss = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      request: '先讨论周远为什么停顿',
      selectedLineIds: [l2Id, l3Id],
    },
    () => {}
  );
  assert.equal(rDiscuss.state, 'succeeded');
  assert.equal(rDiscuss.proposal, null);
  assert.equal((await episodes.get(work.id, ep.episodeId)).episode.scriptRev, 2);
  assert.equal(
    db.prepare('SELECT updated_at FROM works WHERE id = ?').get(work.id).updated_at,
    workUpdatedBeforeDiscuss
  );

  // 2. 停止保护：中途停止返回 cancelled，不新增 conversation、不改剧本
  mode = 'slow';
  const earlyId = randomUUID();
  const early = episodes.directorDiscuss(
    {
      operationId: earlyId,
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      request: '立即停止，不发起模型请求',
      selectedLineIds: [l3Id],
    },
    () => {}
  );
  assert.equal(episodes.directorStop({ workId: work.id, episodeId: ep.episodeId, operationId: earlyId }), true);
  assert.equal((await early).state, 'cancelled');
  assert.equal(db.prepare('SELECT id FROM ai_runs WHERE id = ?').get(earlyId), undefined);
  const stopOpId = randomUUID();
  const slowPromise = episodes.directorDiscuss(
    {
      operationId: stopOpId,
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      request: '这个请求会被中途停止',
      selectedLineIds: [l3Id],
    },
    () => {}
  );
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(episodes.directorStop({ workId: work.id, episodeId: ep.episodeId, operationId: stopOpId }), true);
  slowHold?.();
  const rStopped = await slowPromise;
  assert.equal(rStopped.state, 'cancelled');
  assert.equal((await episodes.get(work.id, ep.episodeId)).directorMessages.length, 2);

  // 3. 提出局部演法提案：服务端自动拦下越界的 L01、标出 L03 覆盖手改冲突、真实计算连录段
  mode = 'propose';
  const rPropose = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      request: '只调整周远的接话',
      selectedLineIds: [l2Id, l3Id],
    },
    () => {}
  );
  assert.equal(rPropose.state, 'succeeded');
  assert.ok(rPropose.proposal);
  assert.deepEqual(rPropose.proposal.affectedLineIds, [l3Id]);
  assert.equal(rPropose.proposal.changes[0].overwritesManual, true);
  assert.ok(rPropose.proposal.conflicts.some((c) => c.includes('手动改过')));
  assert.ok(rPropose.proposal.conflicts.some((c) => c.includes('超出本次引用范围')));
  assert.equal(rPropose.proposal.rerecordSegmentIds.length, 1);

  // 4. 采纳提案 -> script_rev = 3，仅改 L03 指导，不改原文与说话人，记入 production 足迹
  const accepted = await episodes.directorAccept({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: rPropose.proposal.baseScriptRev,
    proposalId: rPropose.proposal.id,
    changes: rPropose.proposal.changes.map((c) => ({ lineId: c.lineId, direction: c.direction })),
  });
  const updatedReport = await episodes.readDirectorReport({ workId: work.id, episodeId: ep.episodeId });
  assert.match(updatedReport, /演法（已采纳调整）先抢半拍/);
  assert.equal(accepted.previousScriptRev, 2);
  assert.equal(accepted.detail.episode.scriptRev, 3);
  assert.equal(accepted.detail.lines[2].direction, '先抢半拍脱口而出，说到“明晚”立刻压低收声');
  assert.equal(accepted.detail.lines[2].body, '我……我说的是明晚。');
  assert.equal(accepted.detail.lines[1].direction, '压低声线质问，语速微快');
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM activity WHERE work_id = ? AND kind = 'production'").get(work.id).n,
    1
  );

  // 5. 撤销 -> 以新版本 script_rev = 4 恢复 rev 2 的手改指导，不删除历史脚本
  const undone = await episodes.directorUndo({
    workId: work.id,
    episodeId: ep.episodeId,
    currentScriptRev: 3,
    targetScriptRev: 2,
  });
  assert.equal(undone.episode.scriptRev, 4);
  assert.equal(undone.lines[2].direction, '作者原手改指导：稍显心虚地低头解释');
  assert.deepEqual(undone.lines[2].manualFields, ['direction']);
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM scripts WHERE work_id = ? AND episode_id = ?').get(work.id, ep.episodeId).n,
    4
  );

  // 6. 旧提案（baseScriptRev = 2）在最新 rev = 4 上绝不能覆盖之后的手改
  await assert.rejects(
    episodes.directorAccept({
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 2,
      proposalId: rPropose.proposal.id,
      changes: [{ lineId: l3Id, direction: '迟到旧提案尝试覆盖' }],
    }),
    /旧提案不能覆盖最新修改/
  );

  // 7. 再次基于最新 rev = 4 采纳，关库重开验证原稿、说话人、采纳结果与对话历史完整留存
  const rPropose2 = await episodes.directorDiscuss(
    {
      operationId: randomUUID(),
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: 4,
      request: '只调整周远的接话',
      selectedLineIds: [l3Id],
    },
    () => {}
  );
  await episodes.directorAccept({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 4,
    proposalId: rPropose2.proposal.id,
    changes: rPropose2.proposal.changes.map((c) => ({ lineId: c.lineId, direction: c.direction })),
  });

  closeDatabase();
  const reopened = open();
  const reopenedEpisodes = createEpisodesService(reopened, new SettingsService(reopened, plainCodec), {
    launchWorker: createInProcessWorkerLauncher(),
  });
  const persisted = await reopenedEpisodes.get(work.id, ep.episodeId);
  assert.equal(persisted?.episode.scriptRev, 5);
  assert.equal(persisted?.lines[2].direction, '先抢半拍脱口而出，说到“明晚”立刻压低收声');
  assert.equal(persisted?.directorMessages.length, 6);
  const options = { workId: work.id, episodeId: ep.episodeId, baseScriptRev: 5 };
  const music = await reopenedEpisodes.directorDiscuss(
    { ...options, operationId: randomUUID(), selectedLineIds: [], request: '去掉配乐，保留敲门声' },
    () => {}
  );
  assert.equal(music.state, 'succeeded');
  assert.equal(music.proposal.soundChanges.length, 1);
  assert.deepEqual(music.proposal.rerecordSegmentIds, []);
  assert.equal((await reopenedEpisodes.get(work.id, ep.episodeId)).soundCues.length, 2);
  const updated = await reopenedEpisodes.directorAccept({
    ...options,
    proposalId: music.proposal.id,
    changes: [],
    soundChanges: music.proposal.soundChanges.map(({ cueId, remove }) => ({ cueId, remove })),
  });
  assert.deepEqual(
    updated.detail.soundCues.map((c) => c.kind),
    ['sfx']
  );
  assert.deepEqual(updated.detail.lines, persisted.lines);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.5 声音安排、拆段、场景声、上传权/缺参考/过期报价拦截与千问 Next 单段试制闭环', async (t) => {
  const { dir, open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);
  const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
  const { PLUS, NEXT } = require('../../dist/modules/voices/qwen.js');

  const makeWav = (seconds = 2) => {
    const pcmLen = Math.round(seconds * 48000);
    const buf = Buffer.alloc(44 + pcmLen);
    buf.write('RIFF');
    buf.writeUInt32LE(buf.length - 8, 4);
    buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(24000, 24);
    buf.writeUInt32LE(48000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(pcmLen, 40);
    return buf;
  };
  const wav2s = makeWav(2);
  const wav3s = makeWav(3);

  const baseUrl = await setupMockLlmServer(t, () => ({
    openingOutline: '# 《停摆的钟》\n- 双人对峙。',
    directorIntro: '紧张贴近。',
    scenes: [
      {
        id: 's1',
        context: '午夜旧宅客厅',
        listener: '听者在桌边',
        turningPoint: '一声闷响打断对话',
        direction: '压低声线克制节奏',
      },
    ],
    lines: [
      {
        id: 'L01',
        sceneId: 's1',
        speakerType: 'narrator',
        speakerName: '旁白',
        body: '门外响了两下。屋里的人忽然都不说话了。',
        sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
        direction: '语速放慢，尾音落稳',
      },
      {
        id: 'L02',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '林夏',
        body: '你不是说，他今晚不回来吗？',
        sourceQuote: '你不是说，他今晚不回来吗？',
        direction: '屏息压低声线发问',
        listeners: ['周远'],
        intent: '逼他开口',
        gapAfterMs: 350,
        trigger: { kind: 'event', context: '听见门把转动' },
      },
      {
        id: 'L03',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '周远',
        body: '我……我说的是明晚。',
        sourceQuote: '我……我说的是明晚。',
        direction: '停顿半拍后压低辩解',
      },
    ],
    segments: [
      { id: 'seg1', lineIds: ['L01'], reason: '开篇点题' },
      { id: 'seg2', lineIds: ['L02', 'L03'], reason: '双人对白连录' },
    ],
    soundCues: [],
  }));

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'S7.5 导演模型',
    fields: { model: 'mock-s75', baseUrl, apiKey: 'sk-s75', proxyMode: 'direct', customProxyUrl: '' },
  });

  // 预置 1 条本地音效与 1 首本地配乐
  const sfxAsset = await storeAudio(db, dir, 'library', wav2s, 'wav');
  const bgmAsset = await storeAudio(db, dir, 'library', wav2s, 'wav');
  db.prepare(
    `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, added_at)
     VALUES ('lib-knock', 'sfx', 'local', '木门轻敲两下', '室内', '["敲门"]', 0, 2000, 'knock.wav', 'WAV', '96 KB', ?, 1000)`
  ).run(sfxAsset);
  db.prepare(
    `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, added_at)
     VALUES ('lib-bgm', 'bgm', 'local', '雨巷低弦', '悬疑', '["悬疑"]', 1, 2000, 'bgm.wav', 'WAV', '96 KB', ?, 1000)`
  ).run(bgmAsset);

  const speechPosts = [];
  let speechDownloads = 0;
  const mockTransport = {
    async post(_config, action, body) {
      speechPosts.push({ action, body });
      return {
        status: 200,
        body: {
          request_id: `req-s75-next-${speechPosts.length}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s75-trial.wav?token=local',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 3.0 },
        },
      };
    },
    async download() {
      speechDownloads += 1;
      return wav3s;
    },
  };

  let quoteTtlMs = 60_000;
  const makeEpisodes = (targetDb = db) =>
    createEpisodesService(targetDb, new SettingsService(targetDb, plainCodec), {
      launchWorker: createInProcessWorkerLauncher(),
      speechTransport: mockTransport,
      quoteTtlMs,
    });

  const episodes = makeEpisodes();
  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  const w1 = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const linId = w1.characters.find((c) => c.name === '林夏').id;
  const w2 = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });
  const zhouId = w2.characters.find((c) => c.name === '周远').id;

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText:
      '旁白：门外响了两下。屋里的人忽然都不说话了。\n林夏：你不是说，他今晚不回来吗？\n周远：我……我说的是明晚。',
  });
  assert.equal(
    (
      await episodes.prepare(
        { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
        () => {}
      )
    ).state,
    'succeeded'
  );

  // === 1. 声音安排、配乐防重叠、拆段与撤销 ===
  const d1 = await episodes.get(work.id, ep.episodeId);
  const sfxRes = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: d1.episode.scriptRev,
    kind: 'sfx',
    libraryItemId: 'lib-knock',
    startLineId: d1.lines[0].id,
    anchorKind: 'end',
    waitBeforeNextLine: true,
    gainDb: 0,
    fadeInMs: 0,
    fadeOutMs: 0,
  });
  assert.equal(sfxRes.detail.soundCues.length, 1);
  assert.equal(sfxRes.detail.soundCues[0].waitBeforeLineId, d1.lines[1].id);

  const bgmRes = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: sfxRes.detail.episode.scriptRev,
    kind: 'bgm',
    libraryItemId: 'lib-bgm',
    startLineId: d1.lines[1].id,
    endLineId: d1.lines[2].id,
    anchorKind: 'start',
    gainDb: -9,
    fadeInMs: 600,
    fadeOutMs: 800,
  });
  assert.equal(bgmRes.detail.soundCues.length, 2);

  // 同区间重复配乐必须拦截
  await assert.rejects(
    episodes.saveSoundCue({
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: bgmRes.detail.episode.scriptRev,
      kind: 'bgm',
      libraryItemId: 'lib-bgm',
      startLineId: d1.lines[1].id,
      endLineId: d1.lines[1].id,
      anchorKind: 'start',
      gainDb: -9,
      fadeInMs: 0,
      fadeOutMs: 0,
    }),
    /已有配乐/
  );

  // 第 2 句受音效 waitBeforeLineId 约束，禁止取消拆段
  await assert.rejects(
    episodes.toggleSegmentBreak({
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: bgmRes.detail.episode.scriptRev,
      lineId: d1.lines[1].id,
    }),
    /等待音效/
  );

  // 移除音效 -> 再撤销恢复
  const removed = await episodes.removeSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: bgmRes.detail.episode.scriptRev,
    cueId: sfxRes.detail.soundCues[0].id,
  });
  assert.equal(removed.detail.soundCues.length, 1);
  const restored = await episodes.directorUndo({
    workId: work.id,
    episodeId: ep.episodeId,
    currentScriptRev: removed.detail.episode.scriptRev,
    targetScriptRev: removed.previousScriptRev,
  });
  assert.equal(restored.soundCues.length, 2);

  // === 2. 单段试制拦截链：未配语音 -> 内置音色无上传权 -> 授权撤销 -> 报价过期 ===
  const seg2 = restored.segments[1];
  await episodes.reviewSpeakers({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    action: 'confirm',
    segmentId: seg2.id,
  });
  const pNoSpeech = await episodes.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(pNoSpeech.ok, false);
  assert.equal(pNoSpeech.code, 'CONFIG');

  settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId: 'ws-s75', apiKey: 'sk-s75-speech', proxyMode: 'direct', customProxyUrl: '' },
  });

  // 绑定内置音色 -> 明确拦截无上传权
  seedUnavailable(db, work.id, linId, 'longanlingxin_v3.1');
  seedUnavailable(db, work.id, zhouId, 'xunanchuan_v3.1');
  const pBuiltin = await episodes.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(pBuiltin.ok, false);
  assert.equal(pBuiltin.code, 'RIGHTS');
  assert.equal(speechPosts.length, 0);

  // 预置两条有授权的个人设计音色（林夏/周远）
  const seedPersonalVoice = async (id, name) => {
    const sampleId = await storeAudio(db, dir, 'voices', wav2s, 'wav');
    db.exec(`
      INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
        VALUES ('job-${id}', 'design', 'ws-s75', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
      UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
    `);
    db.prepare(
      `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
       VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s75', ?, 'neutral', 'young', '清晰自然', '自然清晰中文声线', '门外响了两下，屋里忽然安静下来。', ?, 5000)`
    ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, sampleId);
  };
  await seedPersonalVoice('v-lin', '清冷女声');
  await seedPersonalVoice('v-zhou', '沉稳男声');
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-lin' });
  await works.bindCharacterVoice({ workId: work.id, characterId: zhouId, voiceId: 'v-zhou' });

  // 测试报价过期拦截与取消报价（零云端请求）
  quoteTtlMs = 25;
  const shortEpSvc = makeEpisodes();
  const expPlan = await shortEpSvc.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(expPlan.ok, true);
  await new Promise((r) => setTimeout(r, 40));
  const expConfirm = await shortEpSvc.confirmSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    quoteId: expPlan.quoteId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(expConfirm.state, 'expired');
  assert.equal(speechPosts.length, 0);

  // 正常报价 -> 先取消一次 -> 零请求
  quoteTtlMs = 60_000;
  const normalEpSvc = makeEpisodes();
  const cancelledPlan = await normalEpSvc.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(cancelledPlan.ok, true);
  assert.equal(
    normalEpSvc.cancelTrialQuote({ workId: work.id, episodeId: ep.episodeId, quoteId: cancelledPlan.quoteId }),
    true
  );
  assert.equal(speechPosts.length, 0);

  // === 3. 正式双项授权确认单段试制 -> 只发 1 次 Next POST + 1 次下载 + 落盘回听 + 复用 ===
  const okPlan = await normalEpSvc.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: restored.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(okPlan.ok, true);
  assert.equal(okPlan.references.length, 2);
  assert.ok(okPlan.compiledPreview.includes('@voice1') && okPlan.compiledPreview.includes('@voice2'));

  const trialDone = await normalEpSvc.confirmSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    quoteId: okPlan.quoteId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(trialDone.state, 'ready');
  assert.equal(speechPosts.length, 1);
  assert.equal(speechPosts[0].action, 'SpeechSynthesizer');
  assert.equal(speechPosts[0].body.model, NEXT);
  assert.equal(speechPosts[0].body.input.references.length, 2);
  const prompt = speechPosts[0].body.input.text_prompt;
  for (const phrase of ['听者在桌边', '一声闷响打断对话', '说给周远听', '逼他开口', '听见门把转动', '0.35秒']) {
    assert.ok(prompt.includes(phrase), phrase);
  }
  assert.ok(!prompt.includes('屋里的人忽然都不说话了') && !prompt.includes(zhouId));
  assert.equal(speechDownloads, 1);

  const audioBytes = await normalEpSvc.readSegmentAudio({
    workId: work.id,
    episodeId: ep.episodeId,
    requestId: trialDone.recording.requestId,
  });
  assert.equal(audioBytes.byteLength, wav3s.length);

  // 再次试制同段 -> 直接识别为可复用（reused=true），零新报价
  const reusedPlan = await normalEpSvc.planSegmentTrial({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: trialDone.detail.episode.scriptRev,
    segmentId: seg2.id,
  });
  assert.equal(reusedPlan.ok, true);
  assert.equal(reusedPlan.reused, true);

  // 关库重开后声音安排与本段试制录音均完整留存
  closeDatabase();
  const reopened = open();
  const persisted = await makeEpisodes(reopened).get(work.id, ep.episodeId);
  assert.equal(persisted?.soundCues.length, 2);
  assert.ok(persisted?.segments[1].recording);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.6 确定性混音排程 buildMixPlan 精确对齐 examples/clock-mix.json（20.2s 与换 1.8s 敲门顺延至 20.8s）', () => {
  const { buildMixPlan } = require('../../dist/modules/production/mixer.js');

  const lines = [
    { id: 'L01', position: 1, sceneId: 's1', characterId: 'narrator', body: '门外静了一瞬。', gapAfterMs: null },
    { id: 'L02', position: 2, sceneId: 's1', characterId: 'lin', body: '你不是说他今晚不回来吗？', gapAfterMs: null },
    { id: 'L03', position: 3, sceneId: 's1', characterId: 'zhou', body: '我说的是明晚。', gapAfterMs: null },
    { id: 'L04', position: 4, sceneId: 's1', characterId: 'lin', body: '那你躲什么？', gapAfterMs: null },
    { id: 'L05', position: 5, sceneId: 's1', characterId: 'zhou', body: '我在找拖鞋。', gapAfterMs: null },
    {
      id: 'L06',
      position: 6,
      sceneId: 's1',
      characterId: 'narrator',
      body: '门外忽然传来两下敲门。',
      gapAfterMs: null,
    },
    { id: 'L07', position: 7, sceneId: 's1', characterId: 'lin', body: '别出声。', gapAfterMs: null },
  ];
  const segments = [
    { id: 's1', firstLineId: 'L01', lastLineId: 'L01', firstPosition: 1, lastPosition: 1, lineIds: ['L01'] },
    {
      id: 's2',
      firstLineId: 'L02',
      lastLineId: 'L05',
      firstPosition: 2,
      lastPosition: 5,
      lineIds: ['L02', 'L03', 'L04', 'L05'],
    },
    { id: 's3', firstLineId: 'L06', lastLineId: 'L06', firstPosition: 6, lastPosition: 6, lineIds: ['L06'] },
    { id: 's4', firstLineId: 'L07', lastLineId: 'L07', firstPosition: 7, lastPosition: 7, lineIds: ['L07'] },
  ];
  const segmentRecordings = new Map([
    ['s1', { requestId: 'r1', assetId: 'a1', durationMs: 3000 }],
    ['s2', { requestId: 'r2', assetId: 'a2', durationMs: 12000 }],
    ['s3', { requestId: 'r3', assetId: 'a3', durationMs: 3000 }],
    ['s4', { requestId: 'r4', assetId: 'a4', durationMs: 1000 }],
  ]);
  const marksByRequest = new Map([
    ['r1', [{ lineId: 'L01', startMs: 0, endMs: 3000, quality: 'verified' }]],
    [
      'r2',
      [
        { lineId: 'L02', startMs: 0, endMs: 3800, quality: 'aligned' },
        { lineId: 'L03', startMs: 3800, endMs: 4900, quality: 'aligned' },
        { lineId: 'L04', startMs: 4900, endMs: 6000, quality: 'aligned' },
        { lineId: 'L05', startMs: 8000, endMs: 12000, quality: 'aligned' },
      ],
    ],
    ['r3', [{ lineId: 'L06', startMs: 0, endMs: 3000, quality: 'verified' }]],
    ['r4', [{ lineId: 'L07', startMs: 0, endMs: 1000, quality: 'verified' }]],
  ]);
  const soundCues = [
    {
      id: 'knock',
      kind: 'sfx',
      label: '两下敲门',
      assetId: 'wood',
      libraryItemId: 'lib-wood',
      libraryItemName: '木门轻敲',
      startLineId: 'L06',
      endLineId: null,
      anchorKind: 'end',
      anchorRatio: null,
      offsetMs: 0,
      waitBeforeLineId: 'L07',
      playMode: 'once',
      decision: 'matched',
      gainDb: -8,
      fadeInMs: 0,
      fadeOutMs: 0,
    },
    {
      id: 'low',
      kind: 'bgm',
      label: '低沉弦乐',
      assetId: 'strings',
      libraryItemId: 'lib-strings',
      libraryItemName: '低沉弦乐',
      startLineId: 'L05',
      endLineId: 'L06',
      anchorKind: 'start',
      anchorRatio: null,
      offsetMs: 0,
      waitBeforeLineId: null,
      playMode: 'once',
      decision: 'matched',
      gainDb: -23,
      fadeInMs: 600,
      fadeOutMs: 3000,
    },
  ];

  // 基准：1.2s 敲门 -> 第 4 段在 19200ms 开始，总长 20200ms，BGM 11000..18000ms
  const plan1 = buildMixPlan({
    workId: 'clock',
    episodeId: 'ep1',
    scriptRev: 3,
    mixRev: 2,
    lines,
    segments,
    soundCues,
    segmentRecordings,
    marksByRequest,
    cueAssetDurations: new Map([
      ['wood', 1200],
      ['strings', 30000],
    ]),
  });
  assert.equal(plan1.durationMs, 20200);
  assert.deepEqual(
    plan1.speech.map((s) => [s.segmentId, s.startMs, s.endMs]),
    [
      ['s1', 0, 3000],
      ['s2', 3000, 15000],
      ['s3', 15000, 18000],
      ['s4', 19200, 20200],
    ]
  );
  const bgm1 = plan1.cues.find((c) => c.cueId === 'low');
  assert.equal(bgm1?.startMs, 11000);
  assert.equal(bgm1?.endMs, 18000);

  // 替换为 1.8s 敲门 -> 第 4 段顺延至 19800ms 开始，总长 20800ms
  const plan2 = buildMixPlan({
    workId: 'clock',
    episodeId: 'ep1',
    scriptRev: 3,
    mixRev: 3,
    lines,
    segments,
    soundCues,
    segmentRecordings,
    marksByRequest,
    cueAssetDurations: new Map([
      ['wood', 1800],
      ['strings', 30000],
    ]),
  });
  assert.equal(plan2.durationMs, 20800);
  assert.equal(plan2.speech[3].startMs, 19800);
  assert.equal(plan2.speech[3].endMs, 20800);
});

it('S7.6 整集配音、部分成功与结果未知防重扣、连点互斥、局部返录、更新混音零请求、解绑音色可回听及足迹去重', async (t) => {
  const { dir, open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);
  const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
  const { PLUS } = require('../../dist/modules/voices/qwen.js');

  const makeWav = (seconds = 1.5, freq = 330) => {
    const frames = Math.round(seconds * 24000);
    const dataLen = frames * 2;
    const buf = Buffer.alloc(44 + dataLen);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataLen, 4);
    buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(24000, 24);
    buf.writeUInt32LE(48000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataLen, 40);
    for (let i = 0; i < frames; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * freq * i) / 24000) * 8000);
      buf.writeInt16LE(s, 44 + i * 2);
    }
    return buf;
  };
  const wavRef = makeWav(2, 260);
  const wavSeg = makeWav(1.5, 440);
  const wavCue = makeWav(0.6, 520);

  const baseUrl = await setupMockLlmServer(t, async () => ({
    openingOutline: '# 《停摆的钟》\n- 午夜敲门对峙。',
    directorIntro: '旁白独录开场，后四句连录。',
    scenes: [{ id: 's1', context: '午夜旧宅客厅', direction: '压低声线、节奏紧凑' }],
    lines: [
      {
        id: 'L01',
        sceneId: 's1',
        speakerType: 'narrator',
        speakerName: '旁白',
        body: '门外响了两下。屋里的人忽然都不说话了。',
        sourceQuote: '门外响了两下。屋里的人忽然都不说话了。',
        direction: '低缓叙述，尾音停半拍',
      },
      {
        id: 'L02',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '林夏',
        body: '你不是说，他今晚不回来吗？',
        sourceQuote: '你不是说，他今晚不回来吗？',
        direction: '压低声线急促质问',
      },
      {
        id: 'L03',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '周远',
        body: '我……我说的是明晚。',
        sourceQuote: '我……我说的是明晚。',
        direction: '语塞一下再辩解，尾音发虚',
      },
      {
        id: 'L04',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '林夏',
        body: '那你躲什么？',
        sourceQuote: '那你躲什么？',
        direction: '步步紧逼反问',
      },
      {
        id: 'L05',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '周远',
        body: '我没躲，我在找拖鞋。',
        sourceQuote: '我没躲，我在找拖鞋。',
        direction: '硬撑着强装镇定',
      },
    ],
    segments: [
      { id: 'seg1', lineIds: ['L01'], reason: '开场旁白' },
      { id: 'seg2', lineIds: ['L02', 'L03', 'L04', 'L05'], reason: '四句连录对白' },
    ],
    soundCues: [
      {
        id: 'cue-pending',
        kind: 'sfx',
        label: '未匹配雨声',
        libraryItemId: null,
        startLineId: 'L01',
        endLineId: null,
        anchorKind: 'start',
        anchorRatio: null,
        offsetMs: 0,
        waitBeforeLineId: null,
        playMode: 'once',
        gainDb: -4,
        fadeInMs: 0,
        fadeOutMs: 0,
      },
    ],
  }));

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'S76模拟模型',
    fields: { model: 's76-mock', baseUrl, apiKey: 'sk-s76', proxyMode: 'direct', customProxyUrl: '' },
  });
  settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId: 'ws-s76', apiKey: 'sk-s76-speech', proxyMode: 'direct', customProxyUrl: '' },
  });

  // 预置两条本地自定义 WAV 素材（1 音效、1 配乐）
  const sfxAssetId = await storeAudio(db, dir, 'library/sfx', wavCue, 'wav');
  const bgmAssetId = await storeAudio(db, dir, 'library/bgm', wavSeg, 'wav');
  db.prepare(
    `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, added_at)
     VALUES ('sfx-knock', 'sfx', 'local', '两下敲门', '室内', '["敲门"]', 0, 600, 'knock.wav', 'WAV', '29 KB', ?, 100),
            ('bgm-tense', 'bgm', 'local', '悬疑低音', '悬疑', '["悬疑"]', 1, 1500, 'bgm.wav', 'WAV', '72 KB', ?, 101)`
  ).run(sfxAssetId, bgmAssetId);

  let postCount = 0;
  let behavior = 'ok';
  let slowDelayMs = 0;
  const mockSpeechTransport = {
    async post(_conn, _action, _body) {
      postCount += 1;
      if (slowDelayMs > 0) await new Promise((r) => setTimeout(r, slowDelayMs));
      if (behavior === 'fail-second' && postCount === 2) {
        return { status: 429, body: { code: 'Throttling', message: 'rate limit', request_id: 'req-429' } };
      }
      if (behavior === 'throw-network') {
        throw new Error('ECONNRESET');
      }
      return {
        status: 200,
        body: {
          request_id: `qwen-s76-${postCount}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s76-${postCount}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      if (behavior === 'offline') throw new Error('offline');
      return wavSeg;
    },
  };

  let quoteTtlMs = 60_000;
  const makeEpisodes = (targetDb = db) =>
    createEpisodesService(targetDb, new SettingsService(targetDb, plainCodec), {
      launchWorker: createInProcessWorkerLauncher(),
      speechTransport: mockSpeechTransport,
      codec: plainCodec,
      quoteTtlMs,
    });

  const episodes = makeEpisodes();
  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  const lin = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const zhou = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'supporting' });
  const linId = lin.characters.find((c) => c.name === '林夏').id;
  const zhouId = zhou.characters.find((c) => c.name === '周远').id;

  // 预置 3 个有授权的个人设计音色
  const seedVoice = async (id, name) => {
    const sampleId = await storeAudio(db, dir, 'voices', wavRef, 'wav');
    db.exec(`
      INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
        VALUES ('job-${id}', 'design', 'ws-s76', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
      UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
    `);
    db.prepare(
      `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
       VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s76', ?, 'neutral', 'young', '自然', '自然清晰中文声线', '门外响了两下，屋里的人忽然都不说话了。', ?, 5000)`
    ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, sampleId);
  };
  await seedVoice('v-nar', '低沉旁白');
  await seedVoice('v-lin', '清冷林夏');
  await seedVoice('v-zhou', '沉稳周远');
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'v-nar' });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-lin' });
  await works.bindCharacterVoice({ workId: work.id, characterId: zhouId, voiceId: 'v-zhou' });

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText:
      '旁白：门外响了两下。屋里的人忽然都不说话了。\n林夏：你不是说，他今晚不回来吗？\n周远：我……我说的是明晚。\n林夏：那你躲什么？\n周远：我没躲，我在找拖鞋。',
  });
  const prep = await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
    () => {}
  );
  assert.equal(prep.state, 'succeeded');

  // 加入 1 个已匹配敲门音效与 1 段已匹配配乐（此时剧本中还有 1 个 pending 未匹配雨声）
  let detail = await episodes.get(work.id, ep.episodeId);
  const addSfx = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    kind: 'sfx',
    libraryItemId: 'sfx-knock',
    startLineId: detail.lines[0].id,
    anchorKind: 'end',
    waitBeforeNextLine: true,
    playMode: 'once',
    gainDb: -4,
    fadeInMs: 0,
    fadeOutMs: 0,
  });
  const addBgm = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: addSfx.detail.episode.scriptRev,
    kind: 'bgm',
    libraryItemId: 'bgm-tense',
    startLineId: addSfx.detail.lines[1].id,
    endLineId: addSfx.detail.lines[4].id,
    anchorKind: 'start',
    playMode: 'loop',
    gainDb: -12,
    fadeInMs: 300,
    fadeOutMs: 600,
  });
  detail = addBgm.detail;

  // 1. 存在 pending 素材时预检列出 pendingCueLabels，若直接确认则拦截且零云端请求；略过后才放行
  await episodes.reviewSpeakers({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    action: 'confirm',
  });
  const planWithPending = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  assert.equal(planWithPending.ok, true);
  assert.deepEqual(planWithPending.pendingCueLabels, ['未匹配雨声']);
  const blockedPending = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: detail.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: planWithPending.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(blockedPending.state, 'failed');
  assert.equal(blockedPending.code, 'PENDING_CUES');
  assert.equal(postCount, 0);
  episodes.cancelProduceQuote({ workId: work.id, episodeId: ep.episodeId, quoteId: planWithPending.quoteId });

  const skippedRes = await episodes.skipPendingCues({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  detail = skippedRes.detail;

  // 2. 报价过期拦截 -> 零请求
  quoteTtlMs = 20;
  const shortSvc = makeEpisodes();
  const expPlan = await shortSvc.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  assert.equal(expPlan.ok, true);
  await new Promise((r) => setTimeout(r, 35));
  const expRes = await shortSvc.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: detail.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: expPlan.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(expRes.state, 'expired');
  assert.equal(postCount, 0);
  quoteTtlMs = 60_000;

  // 3. 部分成功恢复：第 1 段成功落盘、第 2 段遇到 429 失败 -> 第 1 段保留可复用，绝不重复扣费
  behavior = 'fail-second';
  const plan1 = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  assert.equal(plan1.ok, true);
  assert.equal(plan1.recordSegments.length, 2);
  const partialRes = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: detail.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: plan1.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(partialRes.state, 'partial');
  assert.equal(partialRes.completedSegments, 1);
  assert.equal(partialRes.totalSegments, 2);
  assert.equal(postCount, 2);

  // 再次预检：第 1 段自动复用，只录第 2 段；同时测试连点并发互斥（仅 1 次成功、另 1 次 IN_FLIGHT 拦截）
  behavior = 'ok';
  slowDelayMs = 80;
  const planResume = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  assert.equal(planResume.ok, true);
  assert.equal(planResume.reuseSegments.length, 1);
  assert.equal(planResume.recordSegments.length, 1);
  assert.equal(planResume.recordSegments[0].firstPosition, 2);
  assert.equal(planResume.recordSegments[0].lastPosition, 5);

  const progressSteps = [];
  const [firstRun, secondClick] = await Promise.all([
    episodes.confirmEpisodeProduce(
      {
        workId: work.id,
        episodeId: ep.episodeId,
        baseScriptRev: detail.episode.scriptRev,
        mode: 'record_and_mix',
        quoteId: planResume.quoteId,
        approveCost: true,
        consentToUpload: true,
      },
      (ev) => progressSteps.push(ev.step)
    ),
    episodes.confirmEpisodeProduce(
      {
        workId: work.id,
        episodeId: ep.episodeId,
        baseScriptRev: detail.episode.scriptRev,
        mode: 'record_and_mix',
        quoteId: planResume.quoteId,
        approveCost: true,
        consentToUpload: true,
      },
      () => {}
    ),
  ]);
  slowDelayMs = 0;
  assert.equal(secondClick.state, 'failed');
  assert.equal(secondClick.code, 'IN_FLIGHT');
  assert.equal(firstRun.state, 'ready');
  assert.equal(firstRun.mix.rev, 1);
  assert.equal(firstRun.recordedCount, 1);
  assert.equal(firstRun.reusedCount, 1);
  assert.equal(postCount, 3); // 仅补录了第 2 段 1 次！
  assert.ok(progressSteps.includes('record') && progressSteps.includes('mix') && progressSteps.includes('done'));
  detail = firstRun.detail;
  assert.equal(detail.episode.status, 'ready');
  assert.equal(detail.mixes.length, 1);

  // 4. 改第 3 句（属于第 2 段 2–5 句连录）-> 预检明确显示返录第 2–5 句，第 1 句复用；先验断网结果未知防重扣，再改句正常返录
  const editedLine3 = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    lineId: detail.lines[2].id,
    direction: '先愣住半秒再低声辩解，语气发虚',
  });
  assert.equal(editedLine3.episode.status, 'changed');
  assert.equal(editedLine3.canRemixOnly, false);

  const planPartialRerecord = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: editedLine3.episode.scriptRev,
  });
  assert.equal(planPartialRerecord.ok, true);
  assert.equal(planPartialRerecord.mode, 'record_and_mix');
  assert.equal(planPartialRerecord.recordSegments.length, 1);
  assert.equal(planPartialRerecord.recordSegments[0].firstPosition, 2);
  assert.equal(planPartialRerecord.recordSegments[0].lastPosition, 5);
  assert.equal(planPartialRerecord.reuseSegments.length, 1);
  assert.equal(planPartialRerecord.reuseSegments[0].firstPosition, 1);

  // 注入网络异常 -> 记为 unknown（旧版 mixRev=1 不被破坏），再次预检相同输入被 IN_FLIGHT 拦下防重扣
  behavior = 'throw-network';
  const unknownRes = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: editedLine3.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: planPartialRerecord.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(unknownRes.state, 'unknown');
  assert.equal(postCount, 4);
  const blockedUnknown = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: editedLine3.episode.scriptRev,
  });
  assert.equal(blockedUnknown.ok, false);
  assert.equal(blockedUnknown.code, 'IN_FLIGHT');
  const ids = { workId: work.id, episodeId: ep.episodeId };
  const pending = (await episodes.get(work.id, ep.episodeId)).recovery[0];
  assert.equal(pending.state, 'unknown');
  const cleared = await episodes.recover({ ...ids, action: 'acknowledge', requestId: pending.requestId });
  assert.equal(cleared.recovery.length, 0);
  assert.equal(postCount, 4);
  // 确认旧版成片 rev=1 仍可读取不受影响
  const mix1Bytes = await episodes.readMixAudio({ workId: work.id, episodeId: ep.episodeId, mixRev: 1 });
  assert.ok(mix1Bytes.byteLength > 44);

  // 微调第 3 句后再正常局部返录 -> 仅发 1 次语音请求，产出 mixRev=2
  behavior = 'ok';
  const editedLine3b = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: editedLine3.episode.scriptRev,
    lineId: editedLine3.lines[2].id,
    direction: '停半拍后低声辩解，尾音更轻',
  });
  const planRerecord2 = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: editedLine3b.episode.scriptRev,
  });
  assert.equal(planRerecord2.ok, true);
  assert.equal(planRerecord2.recordSegments.length, 1);
  assert.equal(planRerecord2.reuseSegments.length, 1);

  behavior = 'offline';
  await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: editedLine3b.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: planRerecord2.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  const retry = (await episodes.get(work.id, ep.episodeId)).recovery[0];
  assert.equal(retry.downloadable, true);
  behavior = 'ok';
  const restarted = makeEpisodes();
  const resumed = await restarted.recover({ ...ids, action: 'download', requestId: retry.requestId });
  assert.equal(resumed.recovery.length, 0);
  assert.equal(postCount, 5);
  const rerecordDone = await restarted.confirmEpisodeProduce(
    { ...ids, mode: 'remix_only', baseScriptRev: editedLine3b.episode.scriptRev },
    () => {}
  );
  assert.equal(rerecordDone.state, 'ready');
  assert.equal(rerecordDone.mix.rev, 2);
  assert.equal(rerecordDone.recordedCount, 0);
  assert.equal(rerecordDone.reusedCount, 2);
  assert.equal(postCount, 5);
  detail = rerecordDone.detail;

  // 5. 只去掉独立配乐 -> canRemixOnly 为真，走更新混音，新增人声请求严格为 0，产出 mixRev=3
  const bgmCue = detail.soundCues.find((c) => c.kind === 'bgm');
  assert.ok(bgmCue);
  const removedBgm = await episodes.removeSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    cueId: bgmCue.id,
  });
  assert.equal(removedBgm.detail.episode.status, 'changed');
  assert.equal(removedBgm.detail.canRemixOnly, true);

  const remixPlan = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: removedBgm.detail.episode.scriptRev,
  });
  assert.equal(remixPlan.ok, true);
  assert.equal(remixPlan.mode, 'remix_only');
  assert.equal(remixPlan.recordSegments.length, 0);
  assert.equal(remixPlan.reuseSegments.length, 2);

  const postsBeforeRemix = postCount;
  const remixDone = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: removedBgm.detail.episode.scriptRev,
      mode: 'remix_only',
    },
    () => {}
  );
  assert.equal(remixDone.state, 'ready');
  assert.equal(remixDone.mix.rev, 3);
  assert.equal(remixDone.recordedCount, 0);
  assert.equal(postCount, postsBeforeRemix); // 严格零新增语音请求！

  const restored = await episodes.recover({
    ...ids,
    action: 'restore',
    baseScriptRev: removedBgm.detail.episode.scriptRev,
    baseMixRev: 3,
    mixRev: 1,
  });
  assert.equal(restored.episode.mixRev, 1);
  assert.equal(restored.mixes.length, 3);
  assert.equal(postCount, postsBeforeRemix);
  // 6. 解绑林夏音色（归档删除个人音色）后，旧版版本 1 / 2 / 3 全部仍完整可听（V11）
  db.prepare('UPDATE voices SET archived_at = ? WHERE id = ?').run(Date.now(), 'v-lin');
  const afterDetach = await episodes.get(work.id, ep.episodeId);
  assert.equal(afterDetach.work.characters.find((c) => c.id === linId).voiceId, null);
  assert.equal(afterDetach.mixes.length, 3);
  for (const rev of [1, 2, 3]) {
    const bytes = await episodes.readMixAudio({ workId: work.id, episodeId: ep.episodeId, mixRev: rev });
    assert.ok(bytes.byteLength > 44);
  }

  // 7. 同日反复编辑与制作，activity 表严格去重（H08）
  const activityRows = db
    .prepare('SELECT local_day, kind FROM activity WHERE work_id = ? AND episode_id = ?')
    .all(work.id, ep.episodeId);
  const prodDays = activityRows.filter((r) => r.kind === 'production');
  assert.equal(prodDays.length, 1);

  // 8. 关库重开验证 3 个混音版本完整留存、无外键错误
  closeDatabase();
  const reopened = open();
  const persisted = await makeEpisodes(reopened).get(work.id, ep.episodeId);
  assert.equal(persisted?.mixes.length, 3);
  assert.equal(persisted?.episode.mixRev, 1);
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.7 成片导出：clock-mix.json LRC 时间点、WAV/MP3 320/FLAC/三轨等长分轨、同名不覆盖与不可写目录重试（零语音请求）', async (t) => {
  const { existsSync, readFileSync, writeFileSync } = require('node:fs');
  const { dir, open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const works = createWorksService(db);
  const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
  const { waveInfo } = require('../../dist/infrastructure/audio/index.js');
  const { PLUS } = require('../../dist/modules/voices/qwen.js');
  const { buildMixPlan } = require('../../dist/modules/production/mixer.js');
  const { buildLrcFromMixPlan } = require('../../dist/modules/production/export.js');

  // 1. 核对 examples/clock-mix.json 字幕时间点（[00:19.20] 与换 1.8s 敲门后 [00:19.80]）
  const clockLines = [
    {
      id: 'L01',
      position: 1,
      sceneId: 's1',
      characterId: 'narrator',
      publicName: '旁白',
      body: '门外静了一瞬。',
      gapAfterMs: null,
    },
    {
      id: 'L02',
      position: 2,
      sceneId: 's1',
      characterId: 'lin',
      publicName: '林夏',
      body: '你不是说他今晚不回来吗？',
      gapAfterMs: null,
    },
    {
      id: 'L03',
      position: 3,
      sceneId: 's1',
      characterId: 'zhou',
      publicName: '周远',
      body: '我说的是明晚。',
      gapAfterMs: null,
    },
    {
      id: 'L04',
      position: 4,
      sceneId: 's1',
      characterId: 'lin',
      publicName: '林夏',
      body: '那你躲什么？',
      gapAfterMs: null,
    },
    {
      id: 'L05',
      position: 5,
      sceneId: 's1',
      characterId: 'zhou',
      publicName: '周远',
      body: '我在找拖鞋。',
      gapAfterMs: null,
    },
    {
      id: 'L06',
      position: 6,
      sceneId: 's1',
      characterId: 'narrator',
      publicName: '旁白',
      body: '门外忽然传来两下敲门。',
      gapAfterMs: null,
    },
    { id: 'L07', position: 7, sceneId: 's1', characterId: 'lin', publicName: '林夏', body: '爸？', gapAfterMs: null },
  ];
  const clockSegs = [
    { id: 's1', firstLineId: 'L01', lastLineId: 'L01', firstPosition: 1, lastPosition: 1, lineIds: ['L01'] },
    {
      id: 's2',
      firstLineId: 'L02',
      lastLineId: 'L05',
      firstPosition: 2,
      lastPosition: 5,
      lineIds: ['L02', 'L03', 'L04', 'L05'],
    },
    { id: 's3', firstLineId: 'L06', lastLineId: 'L06', firstPosition: 6, lastPosition: 6, lineIds: ['L06'] },
    { id: 's4', firstLineId: 'L07', lastLineId: 'L07', firstPosition: 7, lastPosition: 7, lineIds: ['L07'] },
  ];
  const clockRecs = new Map([
    ['s1', { requestId: 'r1', assetId: 'a1', durationMs: 3000 }],
    ['s2', { requestId: 'r2', assetId: 'a2', durationMs: 12000 }],
    ['s3', { requestId: 'r3', assetId: 'a3', durationMs: 3000 }],
    ['s4', { requestId: 'r4', assetId: 'a4', durationMs: 1000 }],
  ]);
  const clockMarks = new Map([
    ['r1', [{ lineId: 'L01', startMs: 0, endMs: 3000, quality: 'verified' }]],
    [
      'r2',
      [
        { lineId: 'L02', startMs: 0, endMs: 3800, quality: 'aligned' },
        { lineId: 'L03', startMs: 3800, endMs: 4900, quality: 'aligned' },
        { lineId: 'L04', startMs: 4900, endMs: 6000, quality: 'aligned' },
        { lineId: 'L05', startMs: 8000, endMs: 12000, quality: 'aligned' },
      ],
    ],
    ['r3', [{ lineId: 'L06', startMs: 0, endMs: 3000, quality: 'verified' }]],
    ['r4', [{ lineId: 'L07', startMs: 0, endMs: 1000, quality: 'verified' }]],
  ]);
  const clockCues = [
    {
      id: 'knock',
      kind: 'sfx',
      label: '两下敲门',
      assetId: 'wood',
      libraryItemId: 'lib-wood',
      libraryItemName: '木门轻敲',
      startLineId: 'L06',
      endLineId: null,
      anchorKind: 'end',
      anchorRatio: null,
      offsetMs: 0,
      waitBeforeLineId: 'L07',
      playMode: 'once',
      decision: 'matched',
      gainDb: -8,
      fadeInMs: 0,
      fadeOutMs: 0,
    },
  ];
  const planA = buildMixPlan({
    workId: 'clock',
    episodeId: 'ep1',
    scriptRev: 3,
    mixRev: 2,
    lines: clockLines,
    segments: clockSegs,
    soundCues: clockCues,
    segmentRecordings: clockRecs,
    marksByRequest: clockMarks,
    cueAssetDurations: new Map([['wood', 1200]]),
  });
  const lrcA = buildLrcFromMixPlan(planA, clockLines, []);
  assert.ok(lrcA.includes('[00:19.20]林夏：爸？'), `应包含 [00:19.20]林夏：爸？，实际：\n${lrcA}`);

  const planB = buildMixPlan({
    workId: 'clock',
    episodeId: 'ep1',
    scriptRev: 3,
    mixRev: 3,
    lines: clockLines,
    segments: clockSegs,
    soundCues: clockCues,
    segmentRecordings: clockRecs,
    marksByRequest: clockMarks,
    cueAssetDurations: new Map([['wood', 1800]]),
  });
  const lrcB = buildLrcFromMixPlan(planB, clockLines, []);
  assert.ok(lrcB.includes('[00:19.80]林夏：爸？'), `更换 1.8s 敲门后 LRC 应顺延至 [00:19.80]`);

  // 2. 真实全链路：生成 1 版完整成片后，验证 WAV / MP3 320 / FLAC / 分轨包、同名不覆盖与不可写目录重试
  const makeWav = (seconds = 1.2, freq = 380) => {
    const frames = Math.round(seconds * 24000);
    const dataLen = frames * 2;
    const buf = Buffer.alloc(44 + dataLen);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataLen, 4);
    buf.write('WAVEfmt ', 8);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(24000, 24);
    buf.writeUInt32LE(48000, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataLen, 40);
    for (let i = 0; i < frames; i++) {
      buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 24000) * 6000), 44 + i * 2);
    }
    return buf;
  };
  const wavRef = makeWav(2, 260);
  const wavSeg = makeWav(1.2, 420);
  const wavSfx = makeWav(0.5, 620);
  const wavBgm = makeWav(1.5, 220);

  const baseUrl = await setupMockLlmServer(t, async () => ({
    openingOutline: '# 《停摆的钟》\n- 午夜对峙。',
    directorIntro: '简洁紧凑。',
    scenes: [{ id: 's1', context: '旧宅', direction: '克制低声' }],
    lines: [
      {
        id: 'L01',
        sceneId: 's1',
        speakerType: 'narrator',
        speakerName: '旁白',
        body: '门外响了两下。',
        sourceQuote: '门外响了两下。',
        direction: '低缓起句',
      },
      {
        id: 'L02',
        sceneId: 's1',
        speakerType: 'character',
        speakerName: '林夏',
        body: '你不是说他不回来吗？',
        sourceQuote: '你不是说他不回来吗？',
        direction: '压低声线追问',
      },
    ],
    segments: [
      { id: 'seg1', lineIds: ['L01'], reason: '开场旁白' },
      { id: 'seg2', lineIds: ['L02'], reason: '林夏追问' },
    ],
    soundCues: [],
  }));

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'S77模型',
    fields: { model: 's77-mock', baseUrl, apiKey: 'sk-s77', proxyMode: 'direct', customProxyUrl: '' },
  });
  settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId: 'ws-s77', apiKey: 'sk-s77-speech', proxyMode: 'direct', customProxyUrl: '' },
  });

  const sfxAssetId = await storeAudio(db, dir, 'library/sfx', wavSfx, 'wav');
  const bgmAssetId = await storeAudio(db, dir, 'library/bgm', wavBgm, 'wav');
  db.prepare(
    `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, added_at)
     VALUES ('sfx-s77', 'sfx', 'local', '两下敲门', '室内', '["敲门"]', 0, 500, 'knock.wav', 'WAV', '24 KB', ?, 100),
            ('bgm-s77', 'bgm', 'local', '低沉弦乐', '悬疑', '["悬疑"]', 1, 1500, 'bgm.wav', 'WAV', '72 KB', ?, 101)`
  ).run(sfxAssetId, bgmAssetId);

  let speechPosts = 0;
  const mockTransport = {
    async post() {
      speechPosts += 1;
      return {
        status: 200,
        body: {
          request_id: `qwen-s77-${speechPosts}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s77-${speechPosts}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 1.2 },
        },
      };
    },
    async download() {
      return wavSeg;
    },
  };

  const makeEpisodes = (targetDb = db) =>
    createEpisodesService(targetDb, new SettingsService(targetDb, plainCodec), {
      launchWorker: createInProcessWorkerLauncher(),
      speechTransport: mockTransport,
    });

  const episodes = makeEpisodes();
  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟' });
  const lin = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const linId = lin.characters.find((c) => c.name === '林夏').id;

  const seedVoice = async (id, name) => {
    const sampleId = await storeAudio(db, dir, 'voices', wavRef, 'wav');
    db.exec(`
      INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, result_asset_id, receipt_json, created_at, expires_at)
        VALUES ('job-${id}', 'design', 'ws-s77', '${PLUS}', 'hash-${id}', '{"schemaVersion":1}', '${sampleId}', '{"durationMs":2000}', 1, unixepoch()*1000+60000);
      UPDATE generation_jobs SET approved_at = 2, state = 'sending' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-${id}' WHERE id = 'job-${id}';
      UPDATE generation_jobs SET state = 'ready', remote_id = 'remote-${id}' WHERE id = 'job-${id}';
    `);
    db.prepare(
      `INSERT INTO voices(id, kind, name, model, remote_id, version, workspace_id, job_id, gender, age_band, style, original_prompt, preview_text, sample_asset_id, created_at)
       VALUES (?, 'designed', ?, ?, ?, '1', 'ws-s77', ?, 'neutral', 'young', '自然', '自然清晰中文声线', '门外响了两下，屋里的人忽然都不说话了。', ?, 5000)`
    ).run(id, name, PLUS, `remote-${id}`, `job-${id}`, sampleId);
  };
  await seedVoice('v-s77-nar', '旁白声线');
  await seedVoice('v-s77-lin', '林夏声线');
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'v-s77-nar' });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: 'v-s77-lin' });

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText: '旁白：门外响了两下。\n林夏：你不是说他不回来吗？',
  });
  await episodes.prepare(
    { compactPlan: false, operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
    () => {}
  );
  let detail = await episodes.get(work.id, ep.episodeId);
  const addSfx = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    kind: 'sfx',
    libraryItemId: 'sfx-s77',
    startLineId: detail.lines[0].id,
    anchorKind: 'end',
    waitBeforeNextLine: true,
    playMode: 'once',
    gainDb: -4,
    fadeInMs: 0,
    fadeOutMs: 0,
  });
  const addBgm = await episodes.saveSoundCue({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: addSfx.detail.episode.scriptRev,
    kind: 'bgm',
    libraryItemId: 'bgm-s77',
    startLineId: addSfx.detail.lines[0].id,
    endLineId: addSfx.detail.lines[1].id,
    anchorKind: 'start',
    playMode: 'loop',
    gainDb: -12,
    fadeInMs: 200,
    fadeOutMs: 400,
  });
  detail = addBgm.detail;

  await episodes.reviewSpeakers({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
    action: 'confirm',
  });
  const plan = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: detail.episode.scriptRev,
  });
  const prod = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId: ep.episodeId,
      baseScriptRev: detail.episode.scriptRev,
      mode: 'record_and_mix',
      quoteId: plan.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(prod.state, 'ready');
  const postsBeforeExport = speechPosts;

  const exportDir = path.join(dir, 'external-delivery');

  // 导出中断发生在落盘前，分轨与字幕均不能残留。
  const { withTaskStatus } = require('../../dist/infrastructure/jobs/index.js');
  const controller = new AbortController();
  const events = [];
  const mockWindow = {
    isDestroyed: () => false,
    webContents: {
      isDestroyed: () => false,
      send(_channel, id, label) {
        events.push([id, label]);
        if (label.includes('渲染')) controller.abort();
      },
    },
  };
  const operationId = randomUUID();
  await assert.rejects(
    withTaskStatus(mockWindow, operationId, () =>
      episodes.exportMix(
        {
          workId: work.id,
          episodeId: ep.episodeId,
          operationId,
          mixRev: 1,
          format: 'stems',
          loudnessLufs: null,
          withLrc: true,
          destinationDir: exportDir,
          baseName: '取消样本',
        },
        { signal: controller.signal, onCommit: () => assert.fail('已取消的任务不可写入') }
      )
    ),
    /已取消导出/
  );
  assert.deepEqual(
    events.map((entry) => entry[1]),
    ['核对目录与混音版本', '读取整集母带', '渲染人声、音效与配乐分轨']
  );
  assert.ok(events.every(([id]) => id === operationId));
  assert.equal(existsSync(path.join(exportDir, '取消样本-分轨')), false);
  assert.equal(existsSync(path.join(exportDir, '取消样本.lrc')), false);
  assert.equal(db.prepare('SELECT count(*) AS n FROM exports').get().n, 0);

  // 2a. 默认 WAV + LRC 导出
  const expWav1 = await episodes.exportMix({
    workId: work.id,
    episodeId: ep.episodeId,
    mixRev: 1,
    format: 'wav',
    loudnessLufs: -16,
    withLrc: true,
    destinationDir: exportDir,
    baseName: '停摆的钟-第1集',
  });
  assert.equal(expWav1.exportRecord.files.length, 2);
  assert.ok(existsSync(path.join(exportDir, '停摆的钟-第1集.wav')));
  assert.ok(existsSync(path.join(exportDir, '停摆的钟-第1集.lrc')));
  const firstWavHash = expWav1.exportRecord.files[0].sha256;
  const firstLrcText = readFileSync(path.join(exportDir, '停摆的钟-第1集.lrc'), 'utf8');
  assert.ok(firstLrcText.includes('旁白：门外响了两下。') && firstLrcText.includes('林夏：你不是说他不回来吗？'));

  // 2b. 同名再次导出（关闭 LRC）-> 不覆盖旧 WAV，生成 (2).wav，且绝不删除旧 .lrc
  const expWav2 = await episodes.exportMix({
    workId: work.id,
    episodeId: ep.episodeId,
    mixRev: 1,
    format: 'wav',
    loudnessLufs: -14,
    withLrc: false,
    destinationDir: exportDir,
    baseName: '停摆的钟-第1集',
  });
  assert.equal(expWav2.exportRecord.files.length, 1);
  assert.equal(expWav2.exportRecord.files[0].path, '停摆的钟-第1集 (2).wav');
  assert.ok(existsSync(path.join(exportDir, '停摆的钟-第1集.lrc')));
  assert.equal(expWav1.exportRecord.files[0].sha256, firstWavHash);

  // 2c. MP3 320 与 FLAC
  const expMp3 = await episodes.exportMix({
    workId: work.id,
    episodeId: ep.episodeId,
    mixRev: 1,
    format: 'mp3_320',
    loudnessLufs: -16,
    withLrc: false,
    destinationDir: exportDir,
    baseName: '停摆的钟-第1集',
  });
  assert.ok(expMp3.exportRecord.files[0].path.endsWith('.mp3'));
  assert.ok(readFileSync(expMp3.primaryFilePath).length > 1024);

  const expFlac = await episodes.exportMix({
    workId: work.id,
    episodeId: ep.episodeId,
    mixRev: 1,
    format: 'flac',
    loudnessLufs: null,
    withLrc: false,
    destinationDir: exportDir,
    baseName: '停摆的钟-第1集',
  });
  const flacBytes = readFileSync(expFlac.primaryFilePath);
  assert.equal(flacBytes.toString('ascii', 0, 4), 'fLaC');

  // 2d. 分轨包（三轨同为 48 kHz 立体声且严格等长）
  const expStems = await episodes.exportMix({
    workId: work.id,
    episodeId: ep.episodeId,
    mixRev: 1,
    format: 'stems',
    loudnessLufs: -16,
    withLrc: true,
    destinationDir: exportDir,
    baseName: '停摆的钟-第1集-分轨版',
  });
  assert.equal(expStems.exportRecord.files.length, 4);
  const stemWavs = expStems.exportRecord.files
    .filter((f) => f.type !== 'lrc')
    .map((f) => waveInfo(readFileSync(f.fullPath)));
  assert.equal(stemWavs.length, 3);
  assert.equal(stemWavs[0].rate, 48000);
  assert.equal(stemWavs[0].channels, 2);
  assert.equal(stemWavs[0].seconds, stemWavs[1].seconds);
  assert.equal(stemWavs[1].seconds, stemWavs[2].seconds);

  // 2e. 目录不可写（拿普通文件充当目录）-> 报错提示失败且不新增 exports 记录；换目录重试成功
  const blockedPath = path.join(dir, 'not-a-dir');
  writeFileSync(blockedPath, 'file');
  const countBeforeFail = db.prepare('SELECT count(*) AS n FROM exports').get().n;
  await assert.rejects(
    episodes.exportMix({
      workId: work.id,
      episodeId: ep.episodeId,
      mixRev: 1,
      format: 'wav',
      loudnessLufs: -16,
      withLrc: false,
      destinationDir: blockedPath,
      baseName: '测试失败',
    }),
    /导出目录不可写/
  );
  assert.equal(db.prepare('SELECT count(*) AS n FROM exports').get().n, countBeforeFail);

  // 全程导出与重试零新增语音请求
  assert.equal(speechPosts, postsBeforeExport);

  // 关库重开后导出记录与外部交付文件仍在
  closeDatabase();
  const reopened = open();
  const persisted = await makeEpisodes(reopened).get(work.id, ep.episodeId);
  assert.equal(persisted?.exports.length, 5);
  assert.ok(existsSync(path.join(exportDir, '停摆的钟-第1集.wav')));
  assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7-010/011 清洗保留原文偏移，模型截断缩段，限流后重开只续未完成的区间', async (t) => {
  const { open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const noise = '宝  書 網 ｗ Ｗ w . sample ⑹。ＣＯＭ\r\n[奇\x60书\x60网]2012-5-1310:40:07字数：8079\r\n';
  const ambiguous = '夜读书屋 敬请关注';
  const text =
    noise +
    ambiguous +
    '\r\n' +
    '他说：“去 www.test.cn 看看。”\r\n' +
    Array.from({ length: 60 }, (_, i) => '夜晚第' + i + '次吹起了北风，门外的风声渐渐大了起来。').join('\r\n');
  const { cleanManuscript } = require('@foleystage/shared');
  const clean = cleanManuscript(text);
  assert.equal(clean.removed, 2);
  assert.equal(cleanManuscript('寶  書   網  Ｗ  ω  Ｗ . Ｂ  ā  ο  s Η μ  ⑥ .  ℃ Ο   m').removed, 1);
  assert.equal(cleanManuscript('本书由父亲留给我。\n请记住我们的誓言。').removed, 0);
  assert.equal(clean.text.indexOf('他说'), text.indexOf('他说'));
  assert.deepEqual(clean.candidates, [ambiguous]);
  const sent = [];
  let reviews = 0;
  const baseUrl = await setupMockLlmServer(t, (body) => {
    const ctx = JSON.parse(body.messages.at(-1).content);
    if (!ctx.manuscriptChunk) {
      reviews++;
      return { remove: [0] };
    }
    const raw = ctx.manuscriptChunk;
    sent.push(raw);
    if (sent.length === 1) return { cutOff: true };
    if (sent.length === 3) return { status: 429 };
    const lines = raw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((body, i) => ({
        id: 'l' + i,
        sceneId: 's',
        speakerType: 'narrator',
        body,
        sourceQuote: body,
        direction: '语速平缓',
      }));
    return {
      scenes: [{ id: 's', direction: '轻声讲述' }],
      lines,
      segments: [{ id: 'p', lineIds: lines.map((line) => line.id), reason: '旁白' }],
      soundCues: [],
    };
  });
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '清洗测试',
    fields: { model: 'mock', baseUrl, apiKey: 'sk-test', proxyMode: 'direct', customProxyUrl: '' },
  });
  const service = (database) =>
    createEpisodesService(database, new SettingsService(database, plainCodec), {
      launchWorker: createInProcessWorkerLauncher(),
    });
  const episodes = service(db);
  const created = await episodes.createSingle({
    work: { speechEngine: 'qwen', title: '北风', defaultMode: 'faithful' },
    mode: 'faithful',
    manuscriptText: text,
  });
  const request = {
    compactPlan: false,
    operationId: randomUUID(),
    workId: created.workId,
    episodeId: created.episodeId,
  };
  const first = await episodes.prepare(request, () => {});
  assert.equal(first.reason, 'LIMIT', JSON.stringify(first));
  assert.equal(first.completedChunks, 1);
  assert.ok(sent[1].length < sent[0].length);
  closeDatabase();
  const again = service(open());
  const done = await again.prepare({ ...request, resumeAttempt: first.attempt }, () => {});
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.equal(reviews, 1);
  assert.equal(done.usage.calls, sent.length + reviews);
  assert.equal(sent.filter((chunk) => chunk === sent[1]).length, 1);
  assert.equal(sent[2], sent[3]);
  assert.ok(sent.every((chunk) => !chunk.includes('书屋') && !chunk.includes('字数')));
  const detail = await again.get(created.workId, created.episodeId);
  assert.ok(detail.lines[0].body.includes('www.test.cn'));
  assert.equal(
    detail.lines
      .map((l) => l.body)
      .join('')
      .replace(/\s+/g, ''),
    text.slice(text.indexOf('他说')).replace(/\s+/g, '')
  );
});

it('段内增量只展示完成的台词，跨块转义、嵌套、重复和缩段重启', () => {
  const { createLinePreview } = require('../../dist/modules/director/prepare-preview.js');
  const feed = createLinePreview();
  const line = {
    id: '1',
    speakerType: 'character',
    speakerName: '阿云',
    body: '他说"}]"，我不相信。',
    trigger: { context: '[]' },
  };
  const text = JSON.stringify({
    lines: [line, line, { id: '2', speakerType: 'narrator', body: '推开门。' }],
    segments: [line],
  });
  let prev;
  for (const ch of text) {
    const now = feed(ch);
    if (now?.count === 1) assert.deepEqual(now, { count: 1, speaker: '阿云', excerpt: line.body });
    if (now) prev = now;
  }
  assert.deepEqual(prev, { count: 2, speaker: '旁白', excerpt: '推开门。' });
  assert.equal(createLinePreview()(text.slice(0, 30)), undefined);
});
it('四声自然切分、同声复用、锁定边界与时长检查', () => {
  const { planBoundaries, fitSegments } = require('../../dist/modules/production/segment-limits.js');
  const lines = Array.from('abcdabcd', (id, i) => ({
    position: i + 1,
    id: 'L' + i,
    characterId: id,
    body: '一句。',
    gapAfterMs: i % 4 === 0 ? 300 : 0,
    triggers: [],
  }));
  const voices = new Map(Array.from('abcd', (id) => [id, id]));
  const segs = [0, 4].map((i) => ({
    id: 's' + i,
    firstLineId: lines[i].id,
    lastLineId: lines[i + 3].id,
    lockedBefore: true,
    reason: '',
    sceneSound: null,
  }));
  const fit = fitSegments(segs, lines, voices);
  assert.deepEqual(
    fit.map((s) => s.firstLineId),
    ['L0', 'L1', 'L4', 'L5']
  );
  assert.equal(fit[2].lockedBefore, true);
  voices.set('d', 'a');
  assert.deepEqual(planBoundaries(lines, voices).cuts, []);
  lines[0].body = '字'.repeat(498);
  assert.equal(planBoundaries(lines, voices).cuts[0], 2);
  lines[0].body += '字字';
  assert.match(planBoundaries(lines, voices).reason, /单句/);
});
it('发言处逐句绑定参考音色，指导不含可误读引号或伪造槽位', () => {
  const { compileNextSegmentPrompt } = require('../../dist/modules/production/index.js');
  const roles = ['甲', '乙', '丙'];
  for (const names of [roles, [...roles].reverse()]) {
    const prompt = compileNextSegmentPrompt({
      roleSlots: names.map((characterName, i) => ({ characterName, slot: i + 1 })),
      sceneContext: '“响动”',
      lines: [...names, names[0]].map((characterName, i) => ({
        characterName,
        body: '句' + i,
        direction: '重读“顺手”，@voice9',
      })),
    });
    assert.deepEqual(prompt.match(/@voice\d+/g), ['@voice1', '@voice2', '@voice3', '@voice1']);
    assert.deepEqual(prompt.match(/“[^”]*”/g), ['“句0”', '“句1”', '“句2”', '“句3”']);
  }
});

it('S7-025 署名剧本只返回演法，逐行还原、预览与检查原稿次序', async (t) => {
  const db = setupDb(t).open();
  const settings = new SettingsService(db, plainCodec);
  const {
    scriptIndex,
    expandIndexedLines,
    splitManuscriptChunks,
  } = require('../../dist/modules/director/prepare-helpers.js');
  const { createLinePreview } = require('../../dist/modules/director/prepare-preview.js');
  const index = scriptIndex(SHORT_SCRIPT);
  assert.equal(index.size, 5);
  assert.equal(scriptIndex('音效：敲门。'), null);
  assert.equal(scriptIndex('门后有人。'), null);
  assert.throws(() => expandIndexedLines({ lines: [{ id: 'L2' }] }, index));
  const preview = createLinePreview(index);
  assert.equal(preview('{"lines":[{"id":"L2","direction":"不自觉压低声音"}').speaker, '林夏');
  const body = Array(23).fill(SHORT_SCRIPT).join('\n');
  const pieces = splitManuscriptChunks(body, 1200, true);
  assert.equal(pieces.map((p) => p.text).join(''), body);
  assert.ok(pieces.every((p) => scriptIndex(p.text).size <= 27));
  const baseUrl = await setupMockLlmServer(t, (req) => {
    const ctx = JSON.parse(req.messages.at(-1).content);
    assert.ok(ctx.indexedLines);
    assert.ok(req.messages[0].content.includes('不要抄写台词'));
    const lines = ctx.manuscriptChunk
      .split('\n')
      .map((l) => ({ id: l.split(' ')[0], sceneId: 's', direction: '稍停，尾音轻收，等对方接话' }));
    return {
      lines,
      scenes: [{ id: 's', direction: '沉着克制' }],
      segments: [{ id: 'seg', lineIds: lines.map((l) => l.id), reason: '连续问答' }],
      soundCues: [{ id: 'f', kind: 'sfx', startLineId: 'L2', label: '门后落锁' }],
    };
  });
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '导演测试',
    fields: { model: 'mock', baseUrl, apiKey: 'sk-test', proxyMode: 'direct', customProxyUrl: '' },
  });
  const service = createEpisodesService(db, settings, { launchWorker: createInProcessWorkerLauncher() });
  const { workId, episodeId } = await service.createSingle({
    work: { speechEngine: 'qwen', title: '停摆', defaultMode: 'script' },
    mode: 'script',
    manuscriptText: SHORT_SCRIPT,
  });
  const result = await service.prepare({ compactPlan: false, workId, episodeId, operationId: randomUUID() }, () => {});
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  const detail = await service.get(workId, episodeId);
  assert.deepEqual(
    detail.lines.map((l) => l.body),
    [...index.values()].map((l) => l.body)
  );
  assert.equal(detail.soundCues[0].startLineId, detail.lines[1].id);
  const scope = { workId, episodeId, baseScriptRev: detail.episode.scriptRev };
  await assert.rejects(service.skipPendingCues({ ...scope, generateCueIds: ['missing'] }));
  await service.skipPendingCues({ ...scope, generateCueIds: [detail.soundCues[0].id] });
  assert.equal((await service.get(workId, episodeId)).soundCues[0].autoGenerate, true);
  const checkpoint = JSON.parse(
    db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint'").get().checkpoint_json
  );
  assert.ok(checkpoint.indexed && checkpoint.firstResponseMs !== null && checkpoint.firstLineMs !== null);
});

const { createCompactPlan } = require('../../dist/modules/director/compact-plan.js');

it('B1.1 同段重复对白、跨段改编与推断按原稿定位，缺句与错误编号禁止发布', () => {
  const text = '🌧雨落了。“走！”“走！”\r\n灯灭了。\r\n门开了。';
  const chunk = { text, startOffset: 21, endOffset: 21 + text.length, index: 1, key: 'chunk-1' };
  const plan = createCompactPlan(chunk, 'adapt');
  assert.equal(plan.manuscript, '【S21】🌧雨落了。“【S28】走！”“【S32】走！”\r\n【S37】灯灭了。\r\n【S43】门开了。');
  const lines = [
    { ref: 'S21' },
    { ref: 'S28', speakerType: 'character', speakerName: '甲' },
    { ref: 'S32', speakerType: 'character', speakerName: '乙' },
    { ref: 'S37', through: 'S43', sourceRelation: 'adapt', body: '灯刚灭，门就开了。' },
    { sourceRelation: 'inferred', body: '有人来了。' },
  ].map((item, i) => ({ id: 'l' + i, sceneId: 's', speakerType: 'narrator', direction: '压住尾音等回应', ...item }));
  const input = { scenes: [{ id: 's', direction: '前紧后松' }], lines };
  const { parsed, anchors } = plan.parse(input);
  assert.deepEqual(
    parsed.lines.map((l) => l.body),
    ['🌧雨落了。', '走！', '走！', '灯刚灭，门就开了。', '有人来了。']
  );
  assert.equal(parsed.lines[3].sourceQuote, '灯灭了。\r\n门开了。');
  assert.deepEqual(
    anchors.map((a) => [a.relation, a.startOffset, a.endOffset]),
    [
      ['quote', 21, 27],
      ['quote', 28, 30],
      ['quote', 32, 34],
      ['adapt', 37, 47],
      ['inferred', null, null],
    ]
  );
  const { createLinePreview } = require('../../dist/modules/director/prepare-preview.js');
  const preview = createLinePreview(null, plan.previewBody);
  const part = JSON.stringify(lines[1]);
  assert.equal(preview('{"lines":[' + part.slice(0, -2)), undefined);
  assert.deepEqual(preview(part.slice(-2)), { speaker: '甲', excerpt: '走！', count: 1 });
  for (const [i, patch] of [
    [0, { ref: 'S0' }],
    [0, { ref: 'S26' }],
    [1, { body: '快走！' }],
    [2, { ref: 'S28' }],
    [2, { id: 'l0' }],
    [3, { through: 'S28' }],
    [3, { body: undefined }],
    [3, { sourceRelation: 'quote', body: undefined }],
    [4, { body: undefined }],
    [4, { body: '【S28】走！' }],
  ]) {
    assert.throws(() => plan.parse({ ...input, lines: lines.map((l, j) => (i === j ? { ...l, ...patch } : l)) }));
  }
  assert.equal(plan.parse({ ...input, lines: lines.slice(1) }).complete, false);
  assert.equal(plan.parse(input).complete, true);
  for (const patch of [
    { trigger: { kind: 'line', targetLineId: 'lost' } },
    { trigger: { kind: 'cue', targetCueId: 'lost' } },
    { direction: '平静' },
  ]) {
    assert.throws(() => plan.parse({ ...input, lines: [{ ...lines[0], ...patch }, ...lines.slice(1)] }));
  }
  const faithful = createCompactPlan(chunk, 'faithful');
  const exact = [...lines.slice(0, 3), { ...lines[3], sourceRelation: 'quote', body: '灯灭了。\r\n门开了。' }];
  assert.equal(faithful.parse({ ...input, lines: exact }).parsed.lines[3].body, exact[3].body);
  assert.throws(() => faithful.parse(input));
  assert.throws(() => faithful.parse({ ...input, lines: [exact[0], exact[2], exact[1], exact[3]] }));
  assert.equal(createCompactPlan(chunk, 'script'), null);
  assert.equal(createCompactPlan({ ...chunk, text: '【S0】假编号' }, 'adapt'), null);
});

it('B1.1 编号超预算时保留 full 的分块、角色与接戏前情', () => {
  const { buildPrepareChunkContext } = require('../../dist/agent/context/context-builder.js');
  const params = {
    planFormat: 'full',
    mode: 'adapt',
    manuscriptChunk: '林夏收住了声。',
    workSynopsis: '有人在门外',
    storyOutline: '门已锁',
    cast: [{ id: 'c', name: '林夏', aliases: [], roleType: 'lead', storyProfile: '守夜人' }],
    actingMemory: [{ characterId: 'c', guidance: '护着妹妹' }],
    localSoundLibrary: [],
    previousTail: [{ speaker: '林夏', body: '等等' }],
  };
  const baseline = buildPrepareChunkContext(params);
  const fallback = buildPrepareChunkContext({
    ...params,
    planFormat: 'compact',
    numberedManuscript: '【S0】' + params.manuscriptChunk,
    budgetBytes: Buffer.byteLength(JSON.stringify(baseline.payload)),
  });
  assert.equal(fallback.payload, baseline.payload);
  assert.equal(fallback.planFormat, 'full');
  assert.equal(fallback.meta.promptVersion, baseline.promptVersion);
});

it('B1.1 同稿单变量 HTTP 回放，原稿、对戏、声音落点与千问连录提示一致', async (t) => {
  const db = setupDb(t).open();
  const settings = new SettingsService(db, plainCodec);
  const parts = [
    '风把门外那盏快要熄灭的灯吹得左右乱晃，屋里没有一个人敢先出声。',
    '有人在外面吗？',
    '有人在外面吗？',
    '那盏灯忽然安静下来，隔着一道门，传来钥匙转动的声音。',
  ];
  const text = parts.join('');
  const compact = {
    scenes: [
      { id: 's', direction: '安静中听清第二遍发问', context: '门外有人', listener: '门内', turningPoint: '问话被重复' },
    ],
    lines: [
      { speakerType: 'narrator', direction: '轻描灯影，在出声前让出话头' },
      { speakerType: 'character', speakerName: '林夏', direction: '试探地轻问', listeners: ['周远'], gapAfterMs: 450 },
      {
        speakerType: 'character',
        speakerName: '周远',
        direction: '贴着对方的尾音模仿',
        listeners: ['林夏'],
        trigger: { kind: 'line', targetLineId: 'l1' },
        intent: '试探',
      },
      { speakerType: 'narrator', direction: '顺着回声接下去，重读钥匙' },
    ].map((l, i) => ({ id: 'l' + i, sceneId: 's', ...l, ref: 'S' + parts.slice(0, i).join('').length })),
    segments: [
      { id: 'g', lineIds: ['l0', 'l1', 'l2', 'l3'], reason: '连续问答', carryIn: '接住门口的静默', sceneSound: '微风' },
    ],
    soundCues: [{ id: 'c', kind: 'sfx', startLineId: 'l3', anchorKind: 'end', label: '转钥匙' }],
  };
  const full = {
    ...compact,
    lines: compact.lines.map(({ ref: _ref, ...l }, i) => ({ ...l, body: parts[i], sourceQuote: parts[i] })),
  };
  const calls = [];
  const baseUrl = await setupMockLlmServer(t, (req) => {
    const ctx = JSON.parse(req.messages.at(-1).content);
    calls.push({ ctx, model: req.model, system: req.messages[0].content });
    if (calls.length === 3) return { ...compact, lines: compact.lines.slice(1), segments: [] };
    return ctx.manuscriptChunk.startsWith('【S') ? compact : full;
  });
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '对照',
    fields: { model: 'mock', baseUrl, apiKey: 'sk-test', proxyMode: 'direct', customProxyUrl: '' },
  });
  const service = createEpisodesService(db, settings, { launchWorker: createInProcessWorkerLauncher() });
  const { compileNextSegmentPrompt } = require('../../dist/modules/production/prompt-compiler.js');
  const prompts = [];
  for (const format of ['full', 'compact', 'invalid']) {
    const { workId, episodeId } = await service.createSingle({
      work: { speechEngine: 'qwen', title: '门外', defaultMode: 'adapt' },
      mode: 'adapt',
      manuscriptText: text,
    });
    const request = { workId, episodeId, operationId: randomUUID(), compactPlan: format !== 'full' };
    const result = await service.prepare(request, () => {});
    if (format === 'invalid') {
      assert.equal(result.reason, 'INCOMPLETE_COVERAGE');
      assert.equal(calls.length, 3);
      assert.equal((await service.get(workId, episodeId)).lines.length, 0);
      request.compactPlan = false;
      const resumed = await service.prepare({ ...request, resumeAttempt: result.attempt }, () => {});
      assert.equal(resumed.state, 'succeeded');
      assert.deepEqual(calls[2], calls[3]);
      continue;
    }
    assert.equal(result.state, 'succeeded', JSON.stringify(result));
    assert.equal(result.usage.calls, 1);
    const report = await service.readDirectorReport({ workId, episodeId });
    assert.ok(report.includes(':' + format));
    assert.match(report, /首句草稿 \d+ ms/u);
    const detail = await service.get(workId, episodeId);
    const { lines, segments, scenes, soundCues } = detail;
    assert.deepEqual(
      lines.map((l) => l.body),
      parts
    );
    assert.deepEqual(
      lines.map((l) => l.publicName),
      ['旁白', '林夏', '周远', '旁白']
    );
    assert.deepEqual(
      lines.map((l) => l.sources[0].startOffset),
      parts.map((_, i) => parts.slice(0, i).join('').length)
    );
    assert.deepEqual(
      lines.map((l) => l.direction),
      compact.lines.map((l) => l.direction)
    );
    assert.equal(lines[1].gapAfterMs, 450);
    assert.equal(lines[2].triggers[0].targetLineId, lines[1].id);
    assert.deepEqual(lines[2].listeners, [lines[1].characterId]);
    assert.equal(soundCues[0].startLineId, lines[3].id);
    assert.equal(segments.length, 1);
    assert.equal(segments[0].carryIn, compact.segments[0].carryIn);
    prompts.push(
      compileNextSegmentPrompt({
        sceneContext: scenes[0].context,
        sceneDirection: scenes[0].direction,
        carryIn: segments[0].carryIn,
        sceneSound: segments[0].sceneSound,
        roleSlots: lines
          .slice(0, 3)
          .map((l, i) => ({ characterId: l.characterId, characterName: l.publicName, slot: i + 1 })),
        lines: lines.map((l) => ({ ...l, characterName: l.publicName })),
      })
    );
  }
  assert.equal(prompts[0], prompts[1]);
  assert.equal(calls[0].model, calls[1].model);
  assert.match(calls[1].system, /原句编号/);
  assert.deepEqual(
    { ...calls[1].ctx, manuscriptChunk: calls[1].ctx.manuscriptChunk.replace(/【S\d+】/gu, '') },
    calls[0].ctx
  );
  const sizes = [full, compact].map((o) => JSON.stringify(o).length);
  assert.ok(sizes[1] < sizes[0]);
  t.diagnostic(
    '模拟回复字符数 full / compact ' +
      sizes.join(' / ') +
      '，输入增量（含系统提示） ' +
      (calls[1].system.length - calls[0].system.length + calls[1].ctx.manuscriptChunk.length - text.length)
  );
});

it('B1.2 固定两块原稿，分别在 full 和 compact 内只改变 DeepSeek 思考档位', async (t) => {
  const db = setupDb(t).open();
  const requests = [];
  const direction = '紧接上句，稍稍放慢，把话音留给门外的人';
  const baseUrl = await setupMockLlmServer(t, (request) => {
    requests.push(request);
    const ctx = JSON.parse(request.messages.at(-1).content);
    const lines = ctx.manuscriptChunk
      .trim()
      .split('\n')
      .map((line, i) => {
        const match = /^【(S\d+)】/u.exec(line);
        return {
          id: 'L' + i,
          sceneId: 's',
          speakerType: 'narrator',
          direction,
          ...(match ? { ref: match[1] } : { body: line, sourceQuote: line }),
        };
      });
    return {
      scenes: [{ id: 's', direction: '逐步逼近门口' }],
      lines,
      segments: [{ id: 'g', lineIds: lines.map((l) => l.id), reason: '连讲' }],
    };
  });
  const rows = Array.from({ length: 12 }, (_, i) => '第' + (i + 1) + '次敲门后，屋里传出了很轻的脚步声。');
  for (const compactPlan of [false, true]) {
    let reference;
    for (const effort of [null, 'low', 'off']) {
      const connection = {
        id: 'deepseek',
        configured: true,
        provider: 'deepseek',
        model: 'deepseek-flash',
        effort,
        apiKey: 'fake-key',
        proxyUrl: null,
        baseUrl,
      };
      const service = createEpisodesService(
        db,
        { chatConnection: async () => connection },
        { maxChunkChars: 200, launchWorker: createInProcessWorkerLauncher() }
      );
      const { workId, episodeId } = await service.createSingle({
        work: { speechEngine: 'qwen', title: '敲门', defaultMode: 'adapt' },
        mode: 'adapt',
        manuscriptText: rows.join('\n'),
      });
      const result = await service.prepare({ operationId: randomUUID(), workId, episodeId, compactPlan }, () => {});
      assert.equal(result.state, 'succeeded', JSON.stringify(result));
      assert.equal(requests.length, 2);
      const bodies = requests.splice(0).map(({ thinking, reasoning_effort, ...rest }) => {
        assert.deepEqual(thinking, effort ? { type: effort === 'low' ? 'enabled' : 'disabled' } : undefined);
        assert.equal(reasoning_effort, effort === 'low' ? 'low' : undefined);
        return rest;
      });
      reference ??= bodies;
      assert.deepEqual(bodies, reference);
      const [first, second] = bodies.map((r) => JSON.parse(r.messages.at(-1).content));
      const split = first.manuscriptChunk.trim().split('\n').length;
      assert.deepEqual(
        second.previousTail.map((l) => l.body),
        rows.slice(split - 4, split)
      );
      assert.ok(second.previousTail.every((l) => l.direction === direction));
      const detail = await service.get(workId, episodeId);
      assert.deepEqual(
        detail.lines.map((l) => l.body),
        rows
      );
      const report = await service.readDirectorReport({ workId, episodeId });
      assert.ok(report.includes('思考档位 ' + (effort ?? '模型默认')));
      assert.match(
        report,
        /准备至发布 \d+ ms · 首句草稿生成 \d+ ms · 首块验收 \d+ ms · 初始分块 2 · 验收 2 块 · 规划调用 2 次 · 超限重做 0 次/u
      );
    }
  }
});

const { RECORDING_POLICIES } = require('../../dist/utils/modules/recording-policies.js');
const {
  createPerformancePlan,
  performanceChunks,
  performancePreview,
} = require('../../dist/modules/director/performance-plan.js');

async function setupPerformance(t, manuscriptText, handler, mode = 'faithful', speechEngine = 'ark') {
  const db = setupDb(t).open();
  const settings = new SettingsService(db, plainCodec);
  const requests = [];
  const baseUrl = await setupMockLlmServer(t, (body, headers) => {
    const ctx = JSON.parse(body.messages.at(-1).content);
    requests.push(ctx);
    return handler(ctx, requests.length, { model: body.model, authorization: headers.authorization });
  });
  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '回放导演',
    fields: { model: 'mock', baseUrl, apiKey: 'sk-test', proxyMode: 'direct', customProxyUrl: '' },
  });
  const service = createEpisodesService(db, settings, { launchWorker: createInProcessWorkerLauncher() });
  const { workId, episodeId } = await service.createSingle({
    work: { speechEngine, title: '导演回放', defaultMode: mode },
    mode,
    manuscriptText,
  });
  const request = { workId, episodeId, operationId: randomUUID() };
  const prepare = (resumeAttempt) => service.prepare({ ...request, resumeAttempt }, () => {});
  return { db, service, workId, episodeId, requests, prepare };
}

it('火山整集授权绑定账号，响应缺失时不得继续派发或自动重录', async (t) => {
  const { MockAgent } = require('undici');
  const { createEpisodeProductionService } = require('../../dist/modules/production/service.js');
  const { listPersonalVoices } = require('../../dist/modules/voices/index.js');
  const { bindWorkCharacterVoice } = require('../../dist/modules/characters/index.js');
  const { db, service, workId, episodeId, prepare } = await setupPerformance(
    t,
    '甲：听见了吗？\n乙：听见了。',
    () => ({
      voices: { 甲: '老年，轻声', 乙: '青年，低声' },
      scenes: [
        {
          opening: '门后传来敲门声',
          sound: '低沉的敲门声',
          beats: [
            [1, '甲', '轻声问话'],
            [2, '乙', '压低声音回应', { replyTo: 1 }],
          ],
          ending: '脚步声远去',
        },
      ],
    }),
    'script'
  );
  assert.equal((await prepare()).state, 'succeeded');
  const settings = new SettingsService(db, plainCodec);
  const save = (apiKey) =>
    settings.apply({ type: 'saveArk', draft: { proxyMode: 'direct', customProxyUrl: '', apiKey } });
  await save('test-ark-local-only');
  const { presets } = await listPersonalVoices(db);
  for (const [i, c] of db.prepare('SELECT id FROM characters WHERE work_id=?').all(workId).entries()) {
    bindWorkCharacterVoice(db, { workId, characterId: c.id, voiceId: presets[i].id });
  }
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  let sends = 0;
  agent
    .get('https://ark.cn-beijing.volces.com')
    .intercept({ method: 'POST', path: '/api/v3/contents/generations' })
    .reply(() => {
      sends++;
      return { statusCode: 200, data: { id: 'unknown-ark-receipt' } };
    })
    .persist();
  const manager = createEpisodeProductionService(db, settings, {
    codec: plainCodec,
    arkDispatcher: agent,
    readDetail: (...args) => service.get(...args),
  });
  t.after(() => manager.dispose());
  const detail = await service.get(workId, episodeId);
  await service.reviewSpeakers({ workId, episodeId, baseScriptRev: detail.episode.scriptRev, action: 'confirm' });
  const plan = () =>
    manager.planProductionJob({ workId, episodeId, baseScriptRev: detail.episode.scriptRev, scope: 'episode' });
  const confirm = (jobId, approveCost = true) =>
    manager.confirmProductionJob({ workId, episodeId, jobId, approveCost, consentToUpload: true });
  const initial = await plan();
  assert.ok(initial.ok, initial.message);
  assert.ok(initial.estimatedMicros > 0);
  assert.equal((await confirm(initial.jobId, false)).code, 'CONSENT_REQUIRED');
  await save('test-ark-different-account');
  assert.equal((await confirm(initial.jobId)).ok, false);
  assert.equal(sends, 0);
  const current = await plan();
  assert.ok(current.ok, current.message);
  assert.ok((await confirm(current.jobId)).ok);
  for (let i = 0; i < 200 && manager.getProductionJob(current.jobId).state !== 'failed'; i++)
    await new Promise((r) => setTimeout(r, 10));
  assert.equal(sends, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM requests WHERE state='unknown'").get().n, 1);
  assert.equal((await plan()).ok, false);
  assert.equal(sends, 1);
});

it(
  'P2/P3 冻结导演输出按正式入口完成两轮，复验 15 份火山请求',
  {
    skip: !process.env.FOLEY_P2_FIXTURE || !process.env.FOLEY_P2_SOURCE,
  },
  async (t) => {
    const load = (dir) =>
      JSON.parse(readFileSync(path.join(process.env.FOLEY_P2_FIXTURE, dir, 'director.json'), 'utf8'));
    const first = load('segment-1/duel-01'),
      rest = load('episode-01');
    const text = readFileSync(process.env.FOLEY_P2_SOURCE, 'utf8');
    const { opening, beats, ending } = JSON.parse(first.raw);
    // 历史开场只标演法。按听审已核定的组次和描述顺序补声源，不从演法猜人名。
    const names = ['旁白', '导航电子女声', '宋怀昭', '旁白', '小周', '旁白'];
    const descriptions = opening.split(/[；。]/u);
    const voices = Object.fromEntries([0, 2, 4, 1].map((n, i) => [names[n], descriptions[i + 1]]));
    const start = { voices, scenes: [{ opening, beats: beats.map((b, i) => [b.ids, names[i], b.direction]), ending }] };
    const tail = JSON.parse(rest.raw);
    const { requests, prepare, service, workId, episodeId, db } = await setupPerformance(t, text, (ctx) =>
      ctx.phase === 'opening' ? start : tail
    );
    const presetRoot = path.join(process.env.FOLEY_P2_FIXTURE, 'ark-preset-01');
    const roster = [
      ...readFileSync(path.join(presetRoot, '预置选角与导演稿.md'), 'utf8').matchAll(
        /^(.+?) · (.+?) · (zh_\w+_bigtts)\s*$/gmu
      ),
    ];
    assert.equal(roster.length, 7);
    const settings = new SettingsService(db, plainCodec);
    await settings.apply({
      type: 'saveArk',
      draft: { proxyMode: 'direct', customProxyUrl: '', apiKey: 'test-ark-local-only' },
    });
    const { listPersonalVoices } = require('../../dist/modules/voices/index.js');
    const { bindWorkCharacterVoice } = require('../../dist/modules/characters/index.js');
    const { presets } = await listPersonalVoices(db);
    for (const [, name, , remote] of roster) {
      const preset = presets.find((p) => p.speaker === remote);
      assert.ok(preset, '内置音色目录缺少 ' + remote);
      if (name !== '旁白')
        db.prepare("INSERT INTO characters(work_id,id,name,role_type) VALUES (?,?,?,'supporting')").run(
          workId,
          randomUUID(),
          name
        );
      const characterId = db.prepare('SELECT id FROM characters WHERE work_id=? AND name=?').get(workId, name).id;
      bindWorkCharacterVoice(db, { workId, characterId, voiceId: preset.id });
    }
    const result = await prepare();
    assert.equal(
      result.state,
      'succeeded',
      JSON.stringify(result) + JSON.stringify(requests.map((x) => [x.phase, x.lines?.length]))
    );
    assert.deepEqual(
      requests.map((x) => [x.phase, x.lines.length, x.maxVoices]),
      [
        ['opening', 9, 6],
        ['continuation', 94, 6],
      ]
    );
    assert.equal(requests[1].previous.opening, opening);
    assert.equal(requests[1].previous.ending, ending);
    assert.deepEqual(
      requests[1].lines.map((l) => l[2]),
      rest.input.lines.map((l) => l[2])
    );
    assert.ok(requests.every((x) => !x.localSoundLibrary && !x.manuscriptChunk));
    const detail = await service.get(workId, episodeId);
    assert.deepEqual(
      detail.lines.slice(0, 9).map((l) => l.body),
      first.input.lines.map((l) => l.text)
    );
    assert.deepEqual(
      detail.lines.slice(9).map((l) => l.body),
      rest.input.lines.map((l) => l[2].replace(/^“(.*)”$/u, '$1'))
    );
    assert.equal(detail.soundCues.length, 0);
    assert.equal(detail.segments.length, 15);
    const cast = new Map(
      db
        .prepare('SELECT id,name FROM characters WHERE work_id=?')
        .all(workId)
        .map((c) => [c.id, c.name])
    );
    const { planVocalScope } = require('../../dist/modules/production/vocal-planner.js');
    const plan = await planVocalScope(db, settings, detail, { scope: 'episode' });
    assert.ok(plan.ok, plan.message);
    assert.equal(plan.engine, 'ark');
    const sha = (s) => createHash('sha256').update(s).digest('hex');
    const hashes = [];
    const { MockAgent } = require('undici');
    const { sendArkRecording } = require('../../dist/modules/production/ark.js');
    const agent = new MockAgent();
    agent.disableNetConnect();
    t.after(() => agent.close());
    const config = await settings.recordingConnection('ark');
    for (const [i, job] of plan.plannedJobs.entries()) {
      const part = i + 1;
      for (const forceRerecord of [false, true]) {
        const trial = await planVocalScope(db, settings, detail, {
          scope: 'trial',
          segmentId: job.segmentId,
          forceRerecord,
        });
        assert.ok(trial.ok, trial.message);
        assert.deepEqual(trial.plannedJobs, [job]);
        assert.equal(trial.estimatedMicros, job.estimatedMicros);
      }
      const expected = JSON.parse(
        readFileSync(path.join(presetRoot, 'part-' + String(part).padStart(2, '0'), 'input.json'), 'utf8')
      );
      let body;
      agent
        .get('https://ark.cn-beijing.volces.com')
        .intercept({ method: 'POST', path: '/api/v3/contents/generations' })
        .reply((opts) => {
          body = JSON.parse(opts.body);
          return { statusCode: 403, data: { error: { code: 'OfflineFixture' } } };
        });
      const intercepted = await sendArkRecording(config, job, async () => {}, new AbortController().signal, agent);
      assert.equal(intercepted.code, 'OfflineFixture');
      assert.deepEqual(body, job.request);
      assert.equal(body.model, 'doubao-seed-audio-1-5-261128');
      assert.equal(body.output_format, 'wav');
      assert.deepEqual(body.audio_config, { sample_rate: 48000 });
      assert.deepEqual(
        body.content.slice(1),
        expected.speakers.map((s) => ({
          type: 'audio_url',
          audio_url: { url: 'speaker://' + s },
          role: 'reference_audio',
        })),
        '第 ' + part + ' 段音色'
      );
      const prompt = body.content[0].text;
      const chars = [...prompt];
      const mismatch = [...expected.prompt].findIndex((v, j) => v !== chars[j]);
      assert.ok(prompt === expected.prompt, '第 ' + part + ' 段文本，首次差异位置 ' + mismatch);
      const digest = sha(JSON.stringify(body));
      assert.equal(digest, expected.digest, '第 ' + part + ' 段请求');
      hashes.push(digest);
    }
    assert.equal(sha(hashes.join('\n')), '7a45f14aa03c00d62ccb80d3fe8fe78e673501eadfbc60e66142a69322c1ff0c');
    assert.equal(db.prepare('SELECT count(*) AS n FROM requests').get().n, 0);
    const { createEpisodeProductionService } = require('../../dist/modules/production/service.js');
    const manager = createEpisodeProductionService(db, settings, {
      codec: plainCodec,
      arkDispatcher: agent,
      readDetail: (...args) => service.get(...args),
    });
    t.after(() => manager.dispose());
    const base = { workId, episodeId, baseScriptRev: detail.episode.scriptRev };
    await service.reviewSpeakers({ ...base, action: 'confirm' });
    const args = { ...base, scope: 'episode' };
    const trialArgs = { ...base, scope: 'trial', segmentId: plan.plannedJobs[0].segmentId };
    const confirm = (jobId, approveCost = true) =>
      manager.confirmProductionJob({ workId, episodeId, jobId, approveCost, consentToUpload: true });
    const settle = async (jobId) => {
      for (let i = 0; i < 3000; i++) {
        const { state, message } = manager.getProductionJob(jobId);
        if (['failed', 'scope_changed', 'stopped', 'succeeded'].includes(state)) return { state, message };
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.fail('超时');
    };
    let posts = 0;
    const trial = await manager.planProductionJob(trialArgs);
    assert.ok(trial.ok, trial.message);
    assert.equal(trial.estimatedMicros, plan.plannedJobs[0].estimatedMicros);
    assert.equal((await confirm(trial.jobId, false)).code, 'CONSENT_REQUIRED');
    assert.equal(posts, 0);
    for (const [i, job] of plan.plannedJobs.entries()) {
      const dir = path.join(presetRoot, 'part-' + String(i + 1).padStart(2, '0'));
      const usage = JSON.parse(readFileSync(path.join(dir, 'ark.json'), 'utf8')).usage;
      const pathName = '/offline-' + i;
      agent
        .get('https://ark.cn-beijing.volces.com')
        .intercept({ method: 'POST', path: '/api/v3/contents/generations', body: JSON.stringify(job.request) })
        .reply(() => {
          posts++;
          return {
            statusCode: 200,
            data: { id: 'fixture-' + i, usage, content: { audios: [{ url: 'https://audio.volces.com' + pathName }] } },
          };
        });
      const source = agent.get('https://audio.volces.com');
      if (i === 0) source.intercept({ method: 'GET', path: pathName }).reply(503, 'busy');
      source.intercept({ method: 'GET', path: pathName }).reply(200, () => readFileSync(path.join(dir, 'ark.wav')));
    }
    const confirmed = await confirm(trial.jobId);
    assert.ok(confirmed.ok, confirmed.message);
    const firstResult = await settle(trial.jobId);
    assert.equal(firstResult.state, 'failed', firstResult.message);
    assert.equal(posts, 1, firstResult.message);
    assert.equal((await manager.planProductionJob(args)).code, 'IN_FLIGHT');
    const receipt = db.prepare('SELECT id,state,remote_receipt FROM requests').get();
    assert.equal(receipt.state, 'received');
    const recovered = await manager.recover({ workId, episodeId, requestId: receipt.id, action: 'download' });
    assert.equal(recovered.segments[0].recording, null);
    assert.equal(recovered.segments[0].candidate.requestId, receipt.id);
    assert.equal((await manager.planProductionJob(args)).ok, false);
    const adopt = { ...base, requestId: receipt.id, action: 'adopt' };
    await assert.rejects(manager.recover({ ...adopt, baseScriptRev: 999 }));
    await manager.recover(adopt);
    await assert.rejects(manager.recover(adopt));
    assert.equal(posts, 1);
    const episode = await manager.planProductionJob(args);
    assert.ok(episode.ok, episode.message);
    assert.equal(episode.episode.reuseSegments.length, 1);
    assert.equal(episode.episode.recordSegments.length, 14);
    const started = await confirm(episode.jobId);
    assert.ok(started.ok, started.message);
    const end = await settle(episode.jobId);
    assert.equal(end.state, 'succeeded', end.message);
    assert.equal(posts, 15);
    assert.equal(
      db.prepare("SELECT sum(json_extract(usage_json,'$.duration_ms')) AS ms FROM requests").get().ms,
      925160
    );
    const totals = db
      .prepare(
        "SELECT sum(json_extract(usage_json,'$.rated_micros')) AS micros,count(actual_micros) AS paid FROM requests"
      )
      .get();
    assert.equal((totals.micros / 1000000).toFixed(2), '15.42');
    assert.equal(totals.paid, 0);
    const allReuse = await manager.planProductionJob(args);
    assert.equal(allReuse.mode, 'remix_only', allReuse.message);
    assert.equal(allReuse.estimatedMicros, 0);
    const exportDir = mkdtempSync(path.join(tmpdir(), 'foley-frames-'));
    t.after(() => rmSync(exportDir, { recursive: true, force: true }));
    await service.exportMix({
      workId,
      episodeId,
      operationId: crypto.randomUUID(),
      mixRev: 1,
      format: 'wav',
      loudnessLufs: null,
      withLrc: true,
      destinationDir: exportDir,
      baseName: 'frames',
    });
    const wav = readFileSync(path.join(exportDir, 'frames.wav'));
    assert.equal((wav.length - 44) / 4, 43662527);
    assert.equal(sha(wav.subarray(44)), 'ecbe211753949364382b82d0863cb778cd14cb3d170903e81d21c8d5e07e46fd');
    // 已完成剧集返录时，未采用或放弃均应保留原选段。采用后仅需本地重建。
    await manager.cancelProductionJob({ workId, episodeId, jobId: allReuse.jobId });
    for (const action of ['discard', 'adopt']) {
      const trialAgain = await manager.planProductionJob({ ...trialArgs, forceRerecord: true });
      assert.ok(trialAgain.ok, trialAgain.message);
      agent
        .get('https://ark.cn-beijing.volces.com')
        .intercept({ method: 'POST', path: '/api/v3/contents/generations' })
        .reply(200, {
          id: 'retake-' + action,
          usage: { duration_ms: 64000 },
          content: { audios: [{ url: 'https://audio.volces.com/new-' + action }] },
        });
      agent
        .get('https://audio.volces.com')
        .intercept({ method: 'GET', path: '/new-' + action })
        .reply(200, () => readFileSync(path.join(presetRoot, 'part-01', 'ark.wav')));
      assert.ok((await confirm(trialAgain.jobId)).ok);
      const outcome = await settle(trialAgain.jobId);
      assert.equal(outcome.state, 'succeeded', outcome.message);
      const pending = await service.get(workId, episodeId);
      assert.equal(pending.episode.status, 'ready');
      assert.equal(pending.segments[0].recording.requestId, receipt.id);
      const requestId = pending.segments[0].candidate.requestId;
      const reviewed = await manager.recover({ ...base, action, requestId });
      assert.equal(reviewed.segments[0].recording.requestId, action === 'adopt' ? requestId : receipt.id);
      assert.equal(reviewed.episode.status, action === 'adopt' ? 'changed' : 'ready');
      assert.equal(reviewed.canRemixOnly, action === 'adopt');
      assert.equal(reviewed.work.episodes[0].status, reviewed.episode.status);
    }
    const actual = detail.scenes.map((s) => detail.context.performance[s.id]);
    assert.deepEqual(
      actual.map((s) => s.voices.length),
      [4, 3, 3, 3, 2, 1, 1, 2, 3, 3, 4, 3, 3, 4, 4]
    );
    const expected = [...start.scenes, ...tail.scenes];
    assert.deepEqual(
      detail.scenes.map((s) => s.direction),
      expected.map((s) => s.opening)
    );
    assert.deepEqual(
      actual.map((s) => s.ending),
      expected.map((s) => s.ending)
    );
    assert.deepEqual(
      actual.flatMap((s) => s.beats.flatMap((b) => b.lineIds)),
      detail.lines.map((l) => l.id)
    );
    assert.deepEqual(
      actual.map((s) => s.beats.map((b) => b.sourceIds)),
      expected.map((s) => s.beats.map(([id]) => [id].flat()))
    );
    assert.deepEqual(
      detail.lines.map((l) => [cast.get(l.characterId), l.direction]),
      expected.flatMap((s) => s.beats.flatMap(([id, name, d]) => [id].flat().map(() => [name, d])))
    );
  }
);

it('P2 署名和舞台说明正确分流，手调随段声音、复制切换引擎、撤销均保留声源与接话', async (t) => {
  const text = '音效：屋外响雷。\n甲（低声）：你听见了吗？\n（脚步停住）\n乙：我（轻声）听见了。\n配乐：慢慢退下。';
  const reply = {
    voices: { 甲: '年长，沙哑', 乙: '年轻，气息短' },
    scenes: [
      {
        opening: '两人在门后屏息，雨声由远及近',
        sound: '闷雷在开口前响起，脚步停下后撤掉垫乐',
        beats: [
          [1, '甲', '隔着门低声问，尾字抬起'],
          [2, '乙', '听完压低声音，凑近耳边答', { replyTo: 1 }],
        ],
        ending: '留脚步声的尾响',
      },
    ],
  };
  const { service, workId, episodeId, requests, prepare, db } = await setupPerformance(t, text, () => reply, 'script');
  const result = await prepare();
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  assert.equal(requests.length, 1);
  assert.deepEqual(
    requests[0].stageNotes.map((n) => n.after),
    [0, 1, 2]
  );
  const detail = await service.get(workId, episodeId);
  assert.deepEqual(
    detail.lines.map((l) => l.body),
    ['你听见了吗？', '我听见了。']
  );
  assert.equal(detail.lines[1].triggers[0].targetLineId, detail.lines[0].id);
  assert.equal(detail.segments[0].sceneSound, reply.scenes[0].sound);
  const edited = await service.updateSegmentSound({
    workId,
    episodeId,
    baseScriptRev: detail.episode.scriptRev,
    segmentId: detail.segments[0].id,
    sceneSound: '雷声再远一点',
  });
  assert.deepEqual(edited.detail.context.performance, detail.context.performance);
  const copy = await createWorksService(db).configureEngine({ workId, action: 'copy', engine: 'qwen' });
  const copied = await service.get(copy.id, episodeId);
  assert.deepEqual(copied.context.performance, detail.context.performance);
  assert.equal(copied.segments[0].sceneSound, '雷声再远一点');
  const undone = await service.directorUndo({
    workId,
    episodeId,
    currentScriptRev: edited.detail.episode.scriptRev,
    targetScriptRev: edited.previousScriptRev,
  });
  assert.deepEqual(undone.context.performance, detail.context.performance);
  assert.equal(undone.segments[0].sceneSound, reply.scenes[0].sound);
  assert.equal(copied.soundCues.length, 0);
});

it('P2 余稿中断只重发余稿，衔接已验收的开场，重复台词按独立偏移定位', async (t) => {
  const text = Array(12).fill('她推开窗，远处小巷里的脚步声越来越近，直到路灯下才停下来。').join('\n');
  const { service, workId, episodeId, requests, prepare } = await setupPerformance(t, text, (ctx, n) =>
    n === 2
      ? { status: 429 }
      : {
          voices: { 旁白: '温和低声' },
          scenes: [
            {
              opening: '从窗边切入',
              beats: ctx.lines.map(([id]) => [id, '旁白', '在停下时收住气息，稍等半拍']),
              ending: '脚步停住',
            },
          ],
        }
  );
  const first = await prepare();
  assert.equal(first.reason, 'LIMIT', JSON.stringify(first));
  const done = await prepare(first.attempt);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.deepEqual(
    requests.map((x) => x.phase),
    ['opening', 'continuation', 'continuation']
  );
  assert.deepEqual(requests[1], requests[2]);
  const d = await service.get(workId, episodeId);
  assert.equal(new Set(d.lines.map((l) => l.sources[0].startOffset)).size, 12);
  for (const l of d.lines) assert.equal(text.slice(l.sources[0].startOffset, l.sources[0].endOffset), l.body);
});

it('P2 DeepSeek 均衡规划按预算预分段，开场高续段低，旧断点续做只处理未验收的尾稿', async (t) => {
  const db = setupDb(t).open();
  const sent = [];
  const baseUrl = await setupMockLlmServer(t, (body) => {
    const ctx = JSON.parse(body.messages.at(-1).content);
    sent.push({ body, ctx });
    if (sent.length === 3) return '{"voices":{"旁白":"沉稳"},"scenes":[';
    const plan = {
      voices: { 旁白: '沉稳近讲' },
      scenes: [
        {
          opening: '窗边远处传来脚步声',
          beats: ctx.lines.map(([id]) => [id, '旁白', '在脚步停下时收住气息']),
          ending: '朝门口看去',
        },
      ],
    };
    return JSON.stringify(plan).replace(/}$/, ',}');
  });
  const connection = {
    id: 'ds',
    configured: true,
    provider: 'deepseek',
    model: 'deepseek-flash',
    effort: 'high',
    apiKey: 'fake-key',
    proxyUrl: null,
    baseUrl,
  };
  const service = createEpisodesService(
    db,
    { chatConnection: async () => connection },
    { launchWorker: createInProcessWorkerLauncher() }
  );
  const rows = Array.from(
    { length: 95 },
    (_, i) => '第' + i + '天，她推开窗，远处小巷里的脚步声越来越近，直到路灯下才停下来。'
  );
  const manuscriptText = rows.join('\n');
  const { workId, episodeId } = await service.createSingle({
    work: { speechEngine: 'ark', title: '静夜', defaultMode: 'faithful' },
    mode: 'faithful',
    manuscriptText,
  });
  const input = { workId, episodeId, operationId: randomUUID() };
  const paused = await service.prepare(input, () => {});
  assert.equal(paused.reason, 'INVALID_OUTPUT', JSON.stringify(paused));
  assert.equal(paused.completedChunks, 2);
  assert.ok(paused.totalChunks >= 4);
  assert.equal(sent.length, 3);
  const draft = JSON.parse(
    db.prepare('SELECT pending_json FROM episode_drafts WHERE episode_id=?').get(episodeId).pending_json
  );
  const start = draft.ranges[2][0];
  draft.ranges.splice(
    2,
    draft.ranges.length - 2,
    [start, manuscriptText.length - 35],
    [manuscriptText.length - 35, manuscriptText.length]
  );
  draft.totalChunks = draft.ranges.length;
  db.prepare('UPDATE episode_drafts SET pending_json=? WHERE episode_id=?').run(JSON.stringify(draft), episodeId);
  const done = await service.prepare({ ...input, resumeAttempt: paused.attempt }, () => {});
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  for (const { body, ctx } of sent) {
    assert.deepEqual(body.response_format, { type: 'json_object' });
    assert.equal(body.reasoning_effort, ctx.phase === 'opening' ? 'high' : 'low');
    assert.equal(connection.effort, 'high');
    assert.ok(ctx.lines.length <= 35);
    assert.ok(ctx.lines.reduce((n, line) => n + line[1], 0) <= 1100);
  }
  assert.equal(sent.filter((s) => s.ctx.phase === 'opening').length, 1);
  const steps = db.prepare("SELECT context_meta_json FROM ai_steps WHERE kind='model' ORDER BY step_no").all();
  assert.deepEqual(
    steps.map((s) => JSON.parse(s.context_meta_json).effort),
    sent.map((s) => s.body.reasoning_effort)
  );
  assert.deepEqual(
    sent.filter((_, i) => i !== 2).flatMap((s) => s.ctx.lines.map((l) => l[2])),
    rows
  );
  assert.deepEqual(
    (await service.get(workId, episodeId)).lines.map((l) => l.body),
    rows
  );
  assert.ok(
    db
      .prepare("SELECT json_extract(context_meta_json,'$.usage.firstTextMs') AS ms FROM ai_steps WHERE kind='model'")
      .all()
      .every((row) => typeof row.ms === 'number')
  );
});

it('P2 修复尾逗号不改字符串内标点，不拼接截断回复', () => {
  const { extractJsonObject } = require('../../dist/agent/prompts/index.js');
  const text = '{"x":["保留,]与,}及\\"引号",],}';
  assert.throws(() => extractJsonObject(text));
  assert.deepEqual(extractJsonObject(text, true), { x: ['保留,]与,}及"引号'] });
  const malformed = '{"beats"：[[1，"甲","停一拍，压低：\n再开口"] [2,"乙","轻声接话"，]，]}';
  assert.deepEqual(extractJsonObject(malformed, true), {
    beats: [
      [1, '甲', '停一拍，压低：\n再开口'],
      [2, '乙', '轻声接话'],
    ],
  });
  assert.throws(() => extractJsonObject(malformed));
  assert.throws(() => extractJsonObject('{"x":[{"id":1},', true));
  assert.throws(() => extractJsonObject('{"beats":[[1,"甲","未闭合]]}', true));
});

it('P2 剧本模式续做混合原稿，保留动作和引语的独立出处，只锁定真实署名', async (t) => {
  const first = Array(14).fill('雨里的脚步声停在门外，屋里的人谁也没有说话。').join('\r\n');
  const action = '穿灰衣的老人皱了皱眉：';
  const quote = '“你认得我？”';
  const text = [first, action + quote, '林夏（小声）：认得。', '老人问：「那我是谁？」'].join('\r\n');
  const { service, workId, episodeId, requests, prepare } = await setupPerformance(
    t,
    text,
    (ctx, n) => {
      if (n === 2) return { status: 429 };
      return {
        voices: { 旁白: '低声克制', 老人: '沙哑迟缓', 林夏: '年轻女声' },
        scenes: [
          {
            opening: '门外的雨声渐轻',
            beats: ctx.lines.map(([id, , source, signed]) => [
              id,
              signed ?? (/^[“「]/u.test(source) ? '老人' : '旁白'),
              '压低声音，停半拍后缓缓收尾',
            ]),
            ending: '只留下雨声',
          },
        ],
      };
    },
    'script'
  );
  const paused = await prepare();
  assert.equal(paused.reason, 'LIMIT', JSON.stringify(paused));
  const done = await prepare(paused.attempt);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.deepEqual(
    requests.map((r) => r.phase),
    ['opening', 'continuation', 'continuation']
  );
  assert.deepEqual(requests[1], requests[2]);
  assert.deepEqual(
    requests[2].lines.slice(-5).map((r) => r.slice(2)),
    [[action], [quote], ['林夏（小声）：认得。', '林夏'], ['老人问：'], ['「那我是谁？」']]
  );
  const { lines } = await service.get(workId, episodeId);
  assert.deepEqual(
    lines.slice(-5).map((l) => l.body),
    [action, '你认得我？', '认得。', '老人问：', '那我是谁？']
  );
  for (const [i, l] of lines.slice(-5).entries()) {
    const { startOffset, endOffset } = l.sources[0];
    assert.equal(text.slice(startOffset, endOffset), requests[2].lines.at(i - 5)[2]);
  }
});

it('P2 动作引语不走署名短协议，已知角色和明确的剧本署名仍校验', () => {
  const { scriptIndex, detectManuscriptKind } = require('../../dist/modules/director/prepare-helpers.js');
  const text = '他皱眉："等等。"\n老船长低声道：『别出声。』';
  assert.equal(scriptIndex(text), null);
  assert.equal(detectManuscriptKind(text), 'prose');
  const plan = createPerformancePlan(performanceChunks(text, 12)[0], 'script', RECORDING_POLICIES.ark);
  assert.deepEqual(
    plan.rows.map((r) => r.text),
    ['他皱眉：', '"等等。"', '老船长低声道：', '『别出声。』']
  );
  assert.equal(plan.rows[1].body, '等等。');
  const cast = new Set(['北方守夜人']);
  const signed = '北方守夜人：“等我。”\n林夏：好。';
  assert.equal(scriptIndex(signed, cast).size, 2);
  const p = createPerformancePlan(performanceChunks(signed, 0)[0], 'script', RECORDING_POLICIES.ark, cast);
  assert.deepEqual(
    p.rows.map((r) => r.speaker),
    ['北方守夜人', '林夏']
  );
  assert.throws(
    () =>
      p.parse({
        voices: { 林夏: '年轻女声' },
        scenes: [{ opening: '风声里', beats: [[1, '林夏', '压低声音等对方回应']], ending: '静下来' }],
      }),
    /原句1的说话人与剧本署名不符/
  );
});

it('P2 插入旁白后的同人续说和跨场引用不阻断发布，真正的接话保留，不猜对象也不重发', async (t) => {
  const text = '她按住门把手。\n“别走。”\n她顿了一下，\n“你听见了吗？”\n“听见了。”\n“快走。”';
  const direction = '接住前一句的气息，尾音压低';
  const beats = [
    [1, '旁白', '靠近门边，放慢半拍'],
    [2, '林夏', '轻声喊住对方'],
    [3, '旁白', '短促插入，不打断节奏'],
    [4, '林夏', direction, { replyTo: 2 }],
    [5, '阿远', '听到问话，贴近耳边回答', { replyTo: 4 }],
  ];
  const { service, workId, episodeId, requests, prepare } = await setupPerformance(
    t,
    text,
    () => ({
      voices: { 旁白: '低声近讲', 林夏: '气息微颤', 阿远: '沙哑轻声' },
      scenes: [
        { opening: '门外传来脚步', beats, ending: '脚步忽然停了' },
        { opening: '门锁转动', beats: [[6, '林夏', '突然加快语速', { replyTo: 5 }]], ending: '脚步远去' },
      ],
    }),
    'script'
  );
  const done = await prepare();
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.equal(requests.length, 1);
  const { lines } = await service.get(workId, episodeId);
  assert.deepEqual(
    lines.map((l) => l.body),
    ['她按住门把手。', '别走。', '她顿了一下，', '你听见了吗？', '听见了。', '快走。']
  );
  assert.equal(lines[3].direction, direction);
  assert.equal(lines[3].characterId, lines[1].characterId);
  assert.deepEqual(
    lines.map((l) => l.triggers.map((tr) => tr.targetLineId)),
    [[], [], [], [], [lines[3].id], []]
  );
  assert.match(await service.readDirectorReport({ workId, episodeId }), /已忽略 2 条无效接话标注/u);
});

it('适配器隔离：同一场戏各自计算音色、时长和切点，不修改导演稿', () => {
  const text = ['甲', '乙', '丙', '丁', '戊', '丁'].map((name, i) => name + '：第' + i + '句话。').join('\n');
  const chunk = performanceChunks(text, 0)[0];
  const beats = ['甲', '乙', '丙', '丁', '戊', '丁'].map((name, i) => [i + 1, name, '放轻声音说']);
  beats[2].push({ replyTo: 2 });
  beats[4].push({ replyTo: 4 });
  beats[5].push({ replyTo: 5 });
  const raw = {
    voices: Object.fromEntries(beats.map(([, name]) => [name, '近讲，吐字清楚'])),
    scenes: [{ opening: '门外有人走来', sound: '敲门声', beats, ending: '脚步渐远' }],
  };
  const before = structuredClone(raw);
  const parse = (policy, voices) => createPerformancePlan(chunk, 'script', policy, undefined, voices).parse(raw).parsed;
  const { qwen, ark } = RECORDING_POLICIES;
  const preset = parse(ark);
  assert.equal(preset.segments.length, 1);
  const ref = parse(qwen);
  assert.deepEqual(
    ref.segments.map((s) => s.lineIds),
    [
      ['L1', 'L2', 'L3'],
      ['L4', 'L5', 'L6'],
    ]
  );
  assert.deepEqual(ref.lines, preset.lines);
  assert.deepEqual(ref.performance, preset.performance);
  assert.equal(
    parse(
      qwen,
      new Map([
        ['甲', 'a'],
        ['乙', 'a'],
        ['丙', 'a'],
      ])
    ).segments.length,
    1
  );
  const tight = parse({ ...qwen, maxEstimatedMs: 2400 });
  assert.equal(tight.segments.length, 3);
  assert.deepEqual(
    tight.segments.map((s) => s.sceneSound),
    ['敲门声', null, null]
  );
  assert.throws(() => parse({ ...qwen, maxEstimatedMs: 1000 }), /单句/);
  assert.deepEqual(parse(ark), preset);
  assert.deepEqual(raw, before);
});

it('适配器隔离：千问按出声顺序引用、试制与整集请求相同，乱序角色表仍可复用', async (t) => {
  const { db, service, workId, episodeId, prepare } = await setupPerformance(
    t,
    '甲：谁在门外？\n乙：是我。\n甲：进来吧。',
    () => ({
      voices: { 甲: '轻声', 乙: '低沉' },
      scenes: [
        {
          opening: '屋内近景',
          sound: '门外敲门',
          beats: [
            [1, '甲', '轻声询问'],
            [2, '乙', '隔门回应', { replyTo: 1 }],
            [3, '甲', '轻声应允', { replyTo: 2 }],
          ],
          ending: '开门声渐远',
        },
      ],
    }),
    'script',
    'qwen'
  );
  assert.equal((await prepare()).state, 'succeeded');
  const { allocateStereoWav } = require('../../dist/modules/production/mixer.js');
  const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
  const { PLUS } = require('../../dist/modules/voices/qwen.js');
  const { planVocalScope } = require('../../dist/modules/production/vocal-planner.js');
  const { createEpisodeProductionService } = require('../../dist/modules/production/service.js');
  const settings = new SettingsService(db, plainCodec);
  await settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId: 'ws-adapter', apiKey: 'sk-local-test', proxyMode: 'direct', customProxyUrl: '' },
  });
  const root = db.prepare('SELECT work_root FROM preferences').get().work_root;
  const work = createWorksService(db);
  const wav = allocateStereoWav(192000);
  const samples = [];
  for (const [i, name] of ['甲', '乙'].entries()) {
    const voiceId = 'speaker-' + i;
    const sample = Buffer.from(wav);
    sample.writeInt16LE(100 + i, 44);
    samples.push('data:audio/wav;base64,' + sample.toString('base64'));
    const sampleId = await storeAudio(db, root, 'voices', sample, 'wav');
    const jobId = 'job-' + i;
    db.prepare(
      `INSERT INTO generation_jobs(id,kind,workspace_id,model,input_hash,manifest_json,result_asset_id,receipt_json,created_at,expires_at)
      VALUES (?,'design','ws-adapter',?,?,'{"schemaVersion":1}',?,'{"durationMs":1000}',1,unixepoch()*1000+60000)`
    ).run(jobId, PLUS, jobId, sampleId);
    db.prepare("UPDATE generation_jobs SET approved_at=2,state='sending' WHERE id=?").run(jobId);
    db.prepare("UPDATE generation_jobs SET state='received',provider_request_id=? WHERE id=?").run(jobId, jobId);
    db.prepare("UPDATE generation_jobs SET state='ready',remote_id=? WHERE id=?").run(voiceId, jobId);
    db.prepare(
      `INSERT INTO voices(id,kind,name,model,remote_id,version,workspace_id,job_id,gender,age_band,style,original_prompt,preview_text,sample_asset_id,created_at)
      VALUES (?,'designed',?,?,?,'1','ws-adapter',?,'neutral','young','清晰','自然清晰中文声线','门外有人，他已经等了你很久，你要去见他吗？',?,5000)`
    ).run(voiceId, name, PLUS, voiceId, jobId, sampleId);
    const characterId = db.prepare('select id from characters where work_id=? and name=?').get(workId, name).id;
    await work.bindCharacterVoice({ workId, characterId, voiceId });
  }
  const readDetail = async () => {
    const d = await service.get(workId, episodeId);
    d.work.characters.sort((a, b) => Number(b.name === '乙') - Number(a.name === '乙'));
    return d;
  };
  const detail = await readDetail();
  const args = { workId, episodeId, baseScriptRev: detail.episode.scriptRev, scope: 'episode' };
  const plan = await planVocalScope(db, settings, detail, args);
  assert.ok(plan.ok, plan.message);
  const job = plan.plannedJobs[0];
  assert.deepEqual(
    job.segLines.map((l) => l.slot),
    [1, 2, 1]
  );
  assert.equal(job.compiledInput.adapterVersion, 3);
  const trial = await planVocalScope(db, settings, detail, {
    scope: 'trial',
    segmentId: job.segmentId,
    forceRerecord: true,
  });
  assert.deepEqual(trial.plannedJobs, [job]);
  const long = structuredClone(detail);
  long.scenes[0].direction = '长'.repeat(10001);
  assert.equal((await planVocalScope(db, settings, long, args)).code, 'LIMIT');
  const posts = [];
  const manager = createEpisodeProductionService(db, settings, {
    readDetail,
    codec: plainCodec,
    speechTransport: {
      async post(_config, action, body) {
        posts.push(body);
        return {
          status: 200,
          body: {
            request_id: 'local',
            output: {
              finish_reason: 'stop',
              audio: {
                url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/local.wav',
                expires_at: Math.floor(Date.now() / 1000) + 1800,
              },
            },
            usage: { duration: 1 },
          },
        };
      },
      async download() {
        return wav;
      },
    },
  });
  t.after(() => manager.dispose());
  await service.reviewSpeakers({ workId, episodeId, baseScriptRev: detail.episode.scriptRev, action: 'confirm' });
  const quote = await manager.planProductionJob(args);
  assert.ok(quote.ok, quote.message);
  const confirmed = await manager.confirmProductionJob({
    workId,
    episodeId,
    jobId: quote.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.ok(confirmed.ok, confirmed.message);
  for (let i = 0; i < 300; i++) {
    const { state, message } = manager.getProductionJob(quote.jobId);
    if (['succeeded', 'failed', 'scope_changed', 'stopped'].includes(state)) {
      assert.equal(state, 'succeeded', message);
      break;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal(manager.getProductionJob(quote.jobId).state, 'succeeded');
  assert.equal(posts.length, 1);
  const { seed, ...input } = posts[0].input;
  assert.ok(Number.isInteger(seed));
  assert.equal(input.text_prompt, job.compiledInput.textPrompt);
  assert.deepEqual(
    input.references.map((r) => (r.audio_data === samples[0] ? 0 : r.audio_data === samples[1] ? 1 : -1)),
    [0, 1]
  );
  const reuse = await planVocalScope(db, settings, await readDetail(), args);
  assert.equal(reuse.plannedJobs.length, 0);
  assert.equal(reuse.reusedLineCount, 3);
  assert.equal(
    createHash('sha256')
      .update(JSON.stringify({ model: posts[0].model, input }))
      .digest('hex'),
    '3902ff58cfc887fb3125544f579ef9183d639a241463209ddfbfe17b9342b8b4'
  );
});

it('P2 千问四人同场只拆连录段，保护问答，开场音效与收尾各一次，下一场前情不串位', async (t) => {
  const { compileScenePrompt } = require('../../dist/modules/production/prompt-compiler.js');
  const { performanceTail } = require('../../dist/modules/director/performance-plan.js');
  const text = '甲：听见了吗？\n乙：听见了。\n丙：谁在外面？\n丁：是我。\n甲：开门。';
  const plan = {
    voices: { 甲: '沙哑', 乙: '低沉', 丙: '清亮', 丁: '浑厚' },
    scenes: [
      {
        opening: '门外敲了两下',
        sound: '铃响一次',
        beats: [
          [1, '甲', '压低声音询问'],
          [2, '乙', '放轻声音回答', { replyTo: 1 }],
          [3, '丙', '提高声音发问'],
          [4, '丁', '贴着门低声答', { replyTo: 3 }],
        ],
        ending: '脚步声停住',
      },
      { opening: '灯亮起来', sound: '开关轻响', beats: [[5, '甲', '放缓语速，语气肯定']], ending: '尾音落下' },
    ],
  };
  const { parsed } = createPerformancePlan(performanceChunks(text, 0)[0], 'script', RECORDING_POLICIES.qwen).parse(
    plan
  );
  assert.equal(performanceTail(parsed).sound, '开关轻响');
  const { service, workId, episodeId, requests, prepare } = await setupPerformance(
    t,
    text,
    () => plan,
    'script',
    'qwen'
  );
  const done = await prepare();
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.equal(requests.length, 1);
  const detail = await service.get(workId, episodeId);
  const { lines, segments, scenes } = detail;
  assert.equal(scenes.length, 2);
  assert.deepEqual(
    segments.map((s) => [s.firstPosition, s.lastPosition]),
    [
      [1, 2],
      [3, 4],
      [5, 5],
    ]
  );
  assert.equal(lines[1].triggers[0].targetLineId, lines[0].id);
  assert.equal(lines[3].triggers[0].targetLineId, lines[2].id);
  const [a, b, c] = segments.map((s) => compileScenePrompt(detail, s, [], 'qwen'));
  assert.match(a, /门外敲了两下[\s\S]*铃响一次/u);
  assert.doesNotMatch(a, /脚步声停住/u);
  assert.match(b, /承接上段[\s\S]*脚步声停住/u);
  assert.doesNotMatch(b, /门外敲了两下|铃响一次/u);
  assert.match(c, /开关轻响/u);
});

it('P2 逐项验证原句、设备、改编、接话与两家声源容量，未闭合的流式组不显示', () => {
  const [chunk] = performanceChunks('车里的导航提示：“已经偏航。”\n“知道了。”\n他按下静音键。', 10);
  const p = createPerformancePlan(chunk, 'faithful', RECORDING_POLICIES.ark);
  const d = '收住尾音，给下句留半拍';
  const beats = [
    [1, '旁白', d],
    [2, '导航', d],
    [3, '甲', d],
    [4, '乙', d],
  ];
  const reply = (b) => ({
    voices: { 旁白: '男声', 导航: '电子女声', 甲: '沉稳', 乙: '轻柔' },
    scenes: [{ opening: '从驾驶位切入', beats: b, ending: '静音' }],
  });
  assert.equal(p.parse(reply(beats)).complete, true);
  assert.equal(p.parse(reply(beats.slice(0, -1))).complete, false);
  for (const bad of [
    [1, '导航', d],
    [3, '导航', d],
    [2, '旁白', d],
    [2, '未知', d],
    [2, '导航', d, { body: '新增' }],
  ])
    assert.throws(() => p.parse(reply([beats[0], bad, ...beats.slice(2)])));
  for (const replyTo of [1, 3, 4, 99, 0, 'L2', '未知']) {
    const result = p.parse(reply([beats[0], beats[1], [3, '旁白', d, { replyTo }], beats[3]]));
    assert.equal(result.complete, true);
    assert.equal(result.ignoredReplies, 1);
    assert.equal(result.parsed.lines[2].trigger, null);
  }
  const split = createPerformancePlan(chunk, 'faithful', RECORDING_POLICIES.qwen).parse(reply(beats)).parsed;
  assert.equal(split.scenes.length, 1);
  assert.equal(split.segments.length, 2);
  assert.deepEqual(
    split.segments.flatMap((s) => s.lineIds),
    ['L1', 'L2', 'L3', 'L4']
  );
  assert.equal(p.parse(reply(beats)).parsed.segments.length, 1);
  assert.throws(
    () =>
      createPerformancePlan(performanceChunks('甲：这是我的话。', 0)[0], 'script', RECORDING_POLICIES.ark).parse(
        reply([beats[0]])
      ),
    /署名/
  );
  const preview = performancePreview(p.rows);
  assert.equal(preview('{"beats":[[1,"旁白","慢一点"'), undefined);
  assert.equal(preview('], [2,"导航","轻轻落下"]]}').count, 2);
});

it('P2 消除相邻的相同表演项，拒绝冲突、乱序或缺句，重复原文仍逐一保留', () => {
  const text = '屋里很静。\n屋里很静。\n门外有人。';
  const plan = createPerformancePlan(performanceChunks(text, 0)[0], 'script', RECORDING_POLICIES.ark);
  const act = (id) => [id, '旁白', '放轻声音，停半拍'];
  const parse = (beats) =>
    plan.parse({
      voices: { 旁白: '低沉近讲', 林夏: '带气声' },
      scenes: [{ opening: '听见门响', beats, ending: '收住尾音' }],
    });
  const regular = parse([act(1), act([2, 3])]);
  assert.deepEqual(parse([act(1), act(1), act([2, 2, 3])]), regular);
  assert.equal(regular.anchors.length, 3);
  assert.notEqual(regular.anchors[0].startOffset, regular.anchors[1].startOffset);
  assert.equal(parse([act(1), act(1), act(2)]).complete, false);
  assert.throws(() => parse([act([1, 2, 1, 3])]), /编号不连续/);
  assert.throws(() => parse([act(1), [1, '林夏', '放轻声音，停半拍'], act([2, 3])]), /编号不连续/);
  assert.throws(() => parse([act(1), [1, '旁白', '提高声音追问'], act([2, 3])]), /编号不连续/);
});

it('P2 只兼容无歧义格式差异，保留正文和演法并继续拒绝厂商标记和非法编号', () => {
  const text = '导航提示：“到站了。”\n“在哪儿？”';
  const p = createPerformancePlan(performanceChunks(text, 0)[0], 'adapt', RECORDING_POLICIES.ark);
  const reply = {
    voices: { 旁白: '贴耳', 导航: '清冷女声', 乘客: '年轻女声' },
    scenes: [
      {
        opening: '车内',
        sound: null,
        ending: '停一拍',
        beats: [
          ['1', '旁白', '压低声，向导航让出位置', null],
          [['2'], '导航', '保持平直，“到站”略重', { replyTo: null, body: null }],
          [3, '乘客', '轻声反问', { replyTo: '2', body: '“在哪儿？”' }],
        ],
      },
    ],
    directorIntro: null,
  };
  const { parsed, complete } = p.parse(reply);
  assert.equal(complete, true);
  assert.equal(parsed.lines[1].direction, '保持平直，‘到站’略重');
  assert.equal(parsed.lines[2].body, '“在哪儿？”');
  assert.equal(parsed.lines[2].trigger.targetLineId, 'L2');
  for (const bad of [
    ['1-2', '旁白', '平稳压低'],
    [1, '旁白', '@音频1 代读'],
    [1, '旁白', '轻声说：“现在马上走！”'],
  ]) {
    const changed = structuredClone(reply);
    changed.scenes[0].beats[0] = bad;
    assert.throws(() => p.parse(changed));
  }
});

it('P2 单场与多场容器在本地无损归一，重叠数据、缺场和改写仍拦截', () => {
  const p = createPerformancePlan(performanceChunks('他打开窗。雨停了。', 12)[0], 'faithful', RECORDING_POLICIES.ark);
  const voices = { 旁白: '沉稳、贴近听众' };
  const scene = {
    opening: '临窗轻讲',
    beats: [
      [1, '旁白', '压低声线慢慢开口'],
      [2, '旁白', '停半拍，音量减弱'],
    ],
    ending: '留出余韵',
    sound: '风吹窗帘',
  };
  const good = { voices, scenes: [scene] };
  const original = p.parse(good);
  assert.equal(original.normalizedLayout, false);
  for (const raw of [
    { voices, ...scene },
    { voices, scene },
    { voices, scenes: scene },
    { voices, scenes: { S1: scene } },
    { result: good },
    { plan: good },
    { ...good, phase: 'continuation', maxVoices: 6, scenes: [{ ...scene, sceneId: 'S1' }] },
  ]) {
    const recovered = p.parse(raw);
    assert.equal(recovered.normalizedLayout, true);
    assert.deepEqual(recovered.parsed, original.parsed);
    assert.deepEqual(recovered.anchors, original.anchors);
  }
  const { describePlanError } = require('../../dist/modules/director/performance-plan.js');
  for (const [raw, reason] of [
    [{ voices }, /没有提供场次/],
    [{ voices, scenes: [] }, /为空/],
    [{ voices, scenes: '错误内容' }, /必须是数组/],
    [{ ...good, scene }, /额外字段/],
    [{ ...good, beats: scene.beats }, /额外字段/],
    [{ ...good, 不能回显的字段: 123 }, /额外字段/],
    [{ voices, scenes: { ...scene, ending: null } }, /收尾/],
    [{ voices, scenes: { ...scene, beats: [[1, '旁白', '压低声线慢慢开口', { body: '新的正文' }]] } }, /不可改写/],
  ]) {
    assert.throws(
      () => p.parse(raw),
      (error) => {
        const message = describePlanError(error);
        assert.match(message, reason);
        assert.doesNotMatch(message, /错误内容|不能回显|新的正文/);
        return true;
      }
    );
  }
});

it('P0-03 火山跨段交换有效编号、参考音、正文顺序时发送次数为零，正确引用按选角表排序', async (t) => {
  const { MockAgent } = require('undici');
  const { createEpisodeProductionService } = require('../../dist/modules/production/service.js');
  const ark = require('../../dist/modules/production/ark-recording.js');
  const { listPersonalVoices } = require('../../dist/modules/voices/index.js');
  const { bindWorkCharacterVoice } = require('../../dist/modules/characters/index.js');
  const { db, service, workId, episodeId, prepare } = await setupPerformance(
    t,
    '甲：灯亮了。\n乙：好。\n乙：谁来了？\n甲：我。',
    () => ({
      voices: { 甲: '低沉稳重', 乙: '声音清亮' },
      scenes: [
        {
          opening: '门外有风',
          ending: '屋里变静',
          beats: [
            [1, '甲', '压低声音招呼'],
            [2, '乙', '轻声应下'],
          ],
        },
        {
          opening: '门后有动静',
          ending: '应声而止',
          beats: [
            [3, '乙', '压低声音询问'],
            [4, '甲', '低声回答'],
          ],
        },
      ],
    }),
    'script'
  );
  assert.equal((await prepare()).state, 'succeeded');
  const settings = new SettingsService(db, plainCodec);
  await settings.apply({ type: 'saveArk', draft: { proxyMode: 'direct', customProxyUrl: '', apiKey: 'offline-ark' } });
  const { presets } = await listPersonalVoices(db);
  for (const [i, c] of (await service.get(workId, episodeId)).work.characters.entries()) {
    bindWorkCharacterVoice(db, { workId, characterId: c.id, voiceId: presets[i].id });
  }
  const locator = { workId, episodeId };
  const detail = await service.reviewSpeakers({ ...locator, baseScriptRev: 1, action: 'confirm' });
  assert.equal(detail.segments.length, 2);
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(() => agent.close());
  const sends = [];
  agent
    .get('https://ark.cn-beijing.volces.com')
    .intercept({ method: 'POST', path: '/api/v3/contents/generations' })
    .reply(({ body }) => {
      sends.push(JSON.parse(body));
      return { statusCode: 403, data: { error: { code: 'OfflineFixture' } } };
    })
    .persist();
  const manager = createEpisodeProductionService(db, settings, {
    codec: plainCodec,
    arkDispatcher: agent,
    readDetail: (...args) => service.get(...args),
  });
  t.after(() => manager.dispose());
  const send = ark.executeArkRequest;
  let mutate;
  t.mock.method(ark, 'executeArkRequest', (...args) => {
    mutate(args[2].request.content);
    return send(...args);
  });
  const run = async (change) => {
    mutate = change;
    const plan = await manager.planProductionJob({
      ...locator,
      baseScriptRev: 1,
      scope: 'trial',
      segmentId: detail.segments[1].id,
    });
    assert.ok(plan.ok, plan.message);
    assert.ok(
      (await manager.confirmProductionJob({ ...locator, jobId: plan.jobId, approveCost: true, consentToUpload: true }))
        .ok
    );
    for (let i = 0; i < 200; i++) {
      const snapshot = manager.getProductionJob(plan.jobId);
      if (snapshot.state === 'failed') return snapshot;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.fail('未取得发包结果');
  };
  for (const change of [
    (content) => {
      content[0].text = content[0].text.replace(/（@音频([12])）/gu, (_, n) => '（@音频' + (3 - Number(n)) + '）');
    },
    (content) => {
      [content[1], content[2]] = [content[2], content[1]];
    },
    (content) => {
      content[0].text = content[0].text.replace(/谁来了？|我。/gu, (s) => (s === '谁来了？' ? '我。' : '谁来了？'));
    },
  ]) {
    const blocked = await run(change);
    assert.equal(blocked.reasonCode, 'REQUEST_MAPPING', blocked.errorMessage);
    assert.match(blocked.errorMessage, /第 2 段第 [34] 句/);
    assert.equal(sends.length, 0);
  }
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM requests WHERE state='failed' AND started_at IS NULL AND failure_stage='mapping'"
      )
      .get().n,
    3
  );
  assert.equal((await run(() => {})).reasonCode, 'OfflineFixture');
  assert.equal(sends.length, 1);
  assert.match(sends[0].content[0].text, /乙（@音频2）.*谁来了？[\s\S]*甲（@音频1）.*我。/u);
  assert.deepEqual(
    sends[0].content.slice(1).map((item) => item.audio_url.url),
    [1, 2].map((i) => 'speaker://' + presets[i].speaker)
  );
});

it('P0-01 两家场次短标题、序号归一后逐句不变，拦截冲突、额外对白、动态字段与重复键', () => {
  const { describePlanError, planErrorDiagnostic } = require('../../dist/modules/director/performance-plan.js');
  const { extractJsonObject } = require('../../dist/agent/prompts/index.js');
  for (const policy of [RECORDING_POLICIES.ark, RECORDING_POLICIES.qwen]) {
    const plan = createPerformancePlan(performanceChunks('甲：窗外是谁？\n乙：是风。', 12)[0], 'script', policy);
    const scene = {
      opening: '夜里贴近耳边',
      ending: '声音停住',
      beats: [
        [1, '甲', '压低声音问'],
        [2, '乙', '听完问题低声回应', { replyTo: 1 }],
      ],
    };
    const parse = (labels) => plan.parse({ voices: { 甲: '清亮', 乙: '低沉' }, scenes: [{ ...scene, ...labels }] });
    const expected = parse({});
    for (const labels of [{ title: '风声' }, { sceneTitle: '第一场 · 风声', sceneNo: 1, id: 's01' }]) {
      assert.deepEqual(parse(labels), { ...expected, normalizedLayout: true });
    }
    for (const [labels, kind, type] of [
      [{ title: '甲：“私有文本”' }, 'title', 'string'],
      [{ title: '风声', sceneTitle: '雨声' }, 'title', 'string'],
      [{ title: ['私有文本'] }, 'title', 'array'],
      [{ sceneId: 'S1', sceneNo: 2 }, 'sceneId', 'number'],
      [{ extraDialogue: '私有文本' }, 'dialogue', 'string'],
      [{ 敏感键名: { 其他键: '私有文本' } }, 'unknown', 'object'],
    ]) {
      assert.throws(
        () => parse(labels),
        (error) => {
          const diagnostic = planErrorDiagnostic(error);
          assert.equal(diagnostic.sceneIndex, 1);
          assert.equal(diagnostic.fieldKind, kind);
          assert.equal(diagnostic.valueType, type);
          assert.doesNotMatch(
            describePlanError(error) + JSON.stringify(diagnostic),
            /敏感键名|其他键|私有文本|风声|雨声/
          );
          return true;
        }
      );
    }
  }
  assert.throws(() => extractJsonObject('{"scenes":[{"beats":[],"\\u0062eats":[1]}]}', true), /Duplicate field/);
  assert.deepEqual(extractJsonObject('{"scenes":[{"title":"第一场"},{"title":"第二场"}]}', true).scenes.length, 2);
});

it('P0-01 千问第 2 段冲突后保留前 9 句，主动续做只重排失败段，日志不含动态字段', async (t) => {
  const { readRecentDiagnostics } = require('../../dist/infrastructure/logging/index.js');
  const lines = Array.from({ length: 28 }, (_, n) => '夜里第' + (n + 1) + '次听见门外传来脚步声我没有开门也没有应声。');
  const { requests, prepare, service, workId, episodeId, db } = await setupPerformance(
    t,
    lines.join('\n'),
    (ctx, i) => ({
      voices: { 旁白: '低声' },
      scenes: [
        {
          ...(i === 2 ? { 隐私字段: ['不能落盘的对白'] } : { title: '夜里的脚步声' }),
          opening: '听见动静',
          ending: '放低尾音',
          beats: ctx.lines.map(([id]) => [id, '旁白', '听着脚步放轻声音']),
        },
      ],
    }),
    'adapt',
    'qwen'
  );
  const paused = await prepare();
  assert.equal(paused.completedChunks, 1);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].lines.length, 9);
  const first = db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint'").get();
  const result = await prepare(paused.attempt);
  assert.equal(result.state, 'succeeded', JSON.stringify(result));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].lines, requests[1].lines);
  assert.deepEqual(
    db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint' ORDER BY step_no").get(),
    first
  );
  assert.deepEqual(
    (await service.get(workId, episodeId)).lines.map((line) => line.body),
    lines
  );
  const events = readRecentDiagnostics('director').filter((entry) => entry.meta?.episodeId === episodeId);
  assert.doesNotMatch(
    JSON.stringify(events) + JSON.stringify(requests[2].correction),
    /隐私字段|不能落盘|听着脚步|没有开门/
  );
  const failed = events.find((e) => e.event === 'plan-validation-failed').meta;
  assert.equal(failed.segmentIndex, 2);
  assert.equal(failed.completedChunks, 1);
  assert.equal(failed.fieldKind, 'unknown');
  assert.equal(failed.valueType, 'array');
  assert.equal(failed.itemCount, 1);
  assert.equal(events.filter((e) => e.event === 'plan-validated' && e.meta.layoutRepaired).length, 2);
});

it('P0-01 续段漏排起首两句旁白时保留前9句，纠正只重做本段的19句', async (t) => {
  const { readRecentDiagnostics } = require('../../dist/infrastructure/logging/index.js');
  const opening = Array.from(
    { length: 9 },
    (_, n) => '夜里第' + (n + 1) + '次听见门外传来脚步声我没有开门也没有应声。'
  );
  const rest = ['风'.repeat(38) + '。', '雪'.repeat(65) + '。', ...Array(17).fill('那时我住在城外，门外是一条小巷。')];
  const { requests, prepare, service, workId, episodeId, db } = await setupPerformance(
    t,
    [...opening, ...rest].join('\n'),
    (ctx, i) => ({
      voices: { 旁白: '低声' },
      scenes: [
        {
          opening: '承接冬夜',
          ending: '压低尾音',
          beats: [[ctx.lines.slice(i === 2 ? 2 : 0).map(([id]) => id), '旁白', '先低声回忆，再稍稍加快']],
        },
      ],
    }),
    'adapt',
    'qwen'
  );
  const paused = await prepare();
  assert.equal(paused.state, 'paused');
  assert.equal(paused.completedChunks, 1);
  assert.equal(requests.length, 2);
  assert.match(paused.message, /第2段.*第1场第1组.*收到编号3.*漏排原句1至2.*共19句/);
  assert.equal(requests[0].lines.length, 9);
  assert.equal(requests[1].lines.length, 19);
  assert.equal(requests[1].previous.ending, '压低尾音');
  assert.ok(Object.keys(requests[1]).indexOf('previous') < Object.keys(requests[1]).indexOf('lines'));
  assert.deepEqual(
    requests[1].requiredLineIds,
    Array.from({ length: 19 }, (_, n) => n + 1)
  );
  const { meta } = readRecentDiagnostics('director').find(
    (e) => e.meta?.episodeId === episodeId && e.event === 'plan-validation-failed'
  );
  assert.deepEqual(
    [meta.rule, meta.sceneIndex, meta.groupIndex, meta.lineIndex, meta.receivedLineIndex, meta.missingLineCount],
    ['missing', 1, 1, 1, 3, 2]
  );
  const first = db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint'").get();
  assert.equal((await prepare(paused.attempt)).state, 'succeeded');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].lines, requests[1].lines);
  assert.match(requests[2].correction.issue, /漏排原句1至2/);
  assert.match(requests[2].correction.required, /第一场第一组必须从原句 1 开始.*requiredLineIds/);
  assert.doesNotMatch(JSON.stringify(meta) + JSON.stringify(requests[2].correction), /脚步声|雪雪|风风|小巷/);
  assert.deepEqual(
    db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint' ORDER BY step_no").get(),
    first
  );
  assert.deepEqual(
    (await service.get(workId, episodeId)).lines.map((line) => line.body),
    [...opening, ...rest]
  );
  assert.equal(
    db.prepare("SELECT DISTINCT prompt_version FROM ai_steps WHERE kind='model' AND phase='plan'").get().prompt_version,
    'episode-plan@3.3.0:performance'
  );
});

it('P0-01 跳号、乱序、重复、越界按原句定位，跨场不自动重排', () => {
  const { describePlanError, planErrorDiagnostic } = require('../../dist/modules/director/performance-plan.js');
  const plan = createPerformancePlan(
    performanceChunks('春风。夏雨。秋霜。冬雪。', 0)[0],
    'faithful',
    RECORDING_POLICIES.qwen
  );
  const parse = (ids) =>
    plan.parse({
      voices: { 旁白: '温和' },
      scenes: [1, ids].map((ref) => ({ opening: '换景', ending: '留白', beats: [[ref, '旁白', '慢慢收住尾音']] })),
    });
  for (const [ids, rule, missing, message] of [
    [[2, 4], 'missing', 1, /漏排原句3/],
    [[3, 4, 2], 'reordered', 0, /原句顺序有误/],
    [[1, 2, 3, 4], 'duplicate', 0, /重复引用原句1/],
    [[2, 3, 4, 5], 'overflow', 0, /超出本段范围/],
  ]) {
    assert.throws(
      () => parse(ids),
      (error) => {
        const diagnostic = planErrorDiagnostic(error);
        assert.equal(diagnostic.rule, rule);
        assert.equal(diagnostic.sceneIndex, 2);
        assert.equal(diagnostic.missingLineCount, missing);
        assert.match(describePlanError(error), message);
        return true;
      }
    );
  }
  assert.equal(parse([2, 3, 4]).complete, true);
});

it('P0-03 导演区分第三人称动作、拟声和人物对白，保留原有拟声词、署名与随场声音', () => {
  const { buildEpisodePlanSystemPrompt } = require('../../dist/agent/prompts/index.js');
  const prompt = buildEpisodePlanSystemPrompt({ planFormat: 'performance' });
  assert.match(prompt, /第三人称动作.*归旁白/);
  assert.match(prompt, /拟声词.*保留原文和编号.*归旁白.*本场 sound.*不要.*创建拟音/);
  assert.match(prompt, /设备说出有语义的播报才单独选声/);
  for (const policy of [RECORDING_POLICIES.ark, RECORDING_POLICIES.qwen]) {
    const text = '老周：听到了吗？\n啪！\n老人点了点头，转身离去。\n老周：走吧。';
    const plan = createPerformancePlan(performanceChunks(text, 0)[0], 'script', policy);
    const { parsed, complete, anchors } = plan.parse({
      voices: { 旁白: '低缓克制', 老周: '嗓音微哑' },
      scenes: [
        {
          opening: '两人站在门边',
          ending: '听着脚步远去',
          sound: '话音落下时木门一响，随即安静',
          beats: [
            [1, '老周', '压低声音发问'],
            [2, '旁白', '短促落下，听见响声后留白'],
            [3, '旁白', '跟随动作慢慢讲述'],
            [4, '老周', '低声催促离开'],
          ],
        },
      ],
    });
    assert.equal(complete, true);
    assert.deepEqual(
      parsed.lines.map((l) => l.speakerName),
      ['老周', '旁白', '旁白', '老周']
    );
    assert.deepEqual(
      parsed.lines.map((l) => l.body),
      ['听到了吗？', '啪！', '老人点了点头，转身离去。', '走吧。']
    );
    assert.deepEqual(
      anchors.map(({ startOffset, endOffset }) => text.slice(startOffset, endOffset)),
      text.split('\n')
    );
    assert.match(parsed.segments[0].sceneSound, /木门一响/);
    assert.deepEqual(Object.keys(parsed.performance.voices), ['旁白', '老周']);
  }
});

it('P0-01 保存断点失败不增加已完成段数，保留上一个可恢复断点', async (t) => {
  const lines = Array(34).fill('雨水打湿窗沿，听见远处火车慢慢开过山谷。');
  const { requests, prepare, db } = await setupPerformance(
    t,
    lines.join('\n'),
    (ctx) => ({
      voices: { 旁白: '轻声' },
      scenes: [{ opening: '近讲', ending: '远去', beats: ctx.lines.map(([id]) => [id, '旁白', '停半拍再轻声讲述']) }],
    }),
    'adapt',
    'qwen'
  );
  db.exec(
    "CREATE TEMP TRIGGER fail_second BEFORE INSERT ON ai_steps WHEN NEW.kind='checkpoint' AND NEW.chunk_key='chunk-1' BEGIN SELECT RAISE(ABORT,'STORAGE'); END"
  );
  const paused = await prepare();
  assert.equal(paused.reason, 'STORAGE');
  assert.equal(paused.completedChunks, 1);
  assert.equal(requests.length, 2);
  db.exec('DROP TRIGGER fail_second');
  assert.equal((await prepare(paused.attempt)).state, 'succeeded');
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].lines, requests[1].lines);
});

it('P2 火山 35 句的第 34 组排版变化可本地还原，保留演法、接话、改编与出处', () => {
  const text = Array.from({ length: 35 }, (_, i) => '脚步声' + (i + 1) + '。').join('\n');
  const chunk = { ...performanceChunks(text, 2164, 1100, false)[0], index: 3, key: 'chunk-3' };
  const plan = createPerformancePlan(chunk, 'adapt', RECORDING_POLICIES.ark);
  const beats = plan.lines.map(([id]) => [id, '旁白', '放轻声音，留半拍']);
  const extra = { replyTo: 33, body: '谁还在外面？' };
  const target = [34, '守门人', '屏住呼吸后试探地发问', extra];
  const parse = (...tail) =>
    plan.parse({
      voices: { 旁白: '轻声', 守门人: '气息急促' },
      scenes: [{ opening: '压低声音', beats: [...beats.slice(0, 33), ...tail], ending: '门外安静下来' }],
    });
  const expected = parse(target, beats[34]);
  assert.equal(expected.complete, true);
  assert.equal(expected.parsed.lines[33].trigger.targetLineId, 'L33');
  const object = { lineId: 34, speaker: target[1], direction: target[2], ...extra };
  for (const tail of [[object, beats[34]], [[target, beats[34]]], [...target, beats[34]], [[target], beats[34]]]) {
    const result = parse(...tail);
    assert.equal(result.normalizedLayout, true);
    assert.deepEqual({ ...result, normalizedLayout: false }, expected);
  }
  const { describePlanError } = require('../../dist/modules/director/performance-plan.js');
  for (const bad of [[34, '守门人'], { ...object, voice: '旁白' }, { ...object, other: '秘密' }, null]) {
    assert.throws(
      () => parse(bad, beats[34]),
      (error) => {
        const message = describePlanError(error);
        assert.match(message, /第1场第34组/);
        assert.doesNotMatch(message, /守门人|秘密|试探/);
        return true;
      }
    );
  }
  assert.equal(parse(object).complete, false);
  assert.throws(() => parse({ ...object, lineId: 35 }), /编号不连续/);
  const script = createPerformancePlan(performanceChunks('甲：请进。', 0)[0], 'script', RECORDING_POLICIES.ark);
  assert.throws(
    () =>
      script.parse({
        voices: { 乙: '低声' },
        scenes: [{ opening: '开门', ending: '收声', beats: [{ id: 1, speaker: '乙', direction: '压低声音轻声问候' }] }],
      }),
    /署名不符/
  );
});

it('P2 只修复导演稿字符串外的缺逗号，拒绝截断、断开的编号和缺字段', () => {
  const { extractJsonObject } = require('../../dist/agent/prompts/index.js');
  const raw = '{"beats":[[1 "甲" "停一下，压低：声线" {"replyTo":null}] [2,"乙","接话"]] "ending":"留白"}';
  assert.deepEqual(extractJsonObject(raw, true), {
    beats: [
      [1, '甲', '停一下，压低：声线', { replyTo: null }],
      [2, '乙', '接话'],
    ],
    ending: '留白',
  });
  assert.throws(() => extractJsonObject(raw));
  for (const invalid of ['{"beats":[[1 2,"甲","轻声"]]}', '{"beats":[,]}', '{"beats":[[1,"甲","停一下"]}']) {
    assert.throws(() => extractJsonObject(invalid, true));
  }
});

it('P2 火山长稿在已验收段后遇到非法回复，只有用户续做才请求失败段，容器偏差本地消化', async (t) => {
  const lines = Array.from({ length: 42 }, (_, i) => '门口第' + (i + 1) + '次响起脚步声，屋里没有人应答。');
  const { requests, prepare, service, workId, episodeId } = await setupPerformance(
    t,
    lines.join('\n'),
    (ctx, i) => {
      if (i === 2) return '{"voices":{"旁白":"轻声"},"scenes":[{"beats":[[1,"旁白","放慢速度"]}';
      return {
        voices: { 旁白: '温和贴耳' },
        scenes: [
          {
            opening: '放低声音',
            ending: '收住尾音',
            beats: ctx.lines.map(([id]) =>
              id === 2 ? { id, speaker: '旁白', direction: '在门口处稍停' } : [id, '旁白', '收束尾音，渐弱']
            ),
          },
        ],
      };
    },
    'adapt'
  );
  const paused = await prepare();
  assert.equal(paused.completedChunks, 1);
  assert.equal(paused.reason, 'INVALID_OUTPUT');
  assert.equal(requests.length, 2);
  const done = await prepare(paused.attempt);
  assert.equal(done.state, 'succeeded', JSON.stringify(done));
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[2].lines, requests[1].lines);
  assert.match(requests[2].correction.required, /逐组核对 beats/);
  assert.deepEqual(
    (await service.get(workId, episodeId)).lines.map((line) => line.body),
    lines
  );
});

it('P2 结构失败显示具体场次和原句，恢复时保留诊断，只有主动重试才重新规划', async (t) => {
  const { service, workId, episodeId, prepare, requests, db } = await setupPerformance(
    t,
    '灯灭了。\n窗外传来脚步。',
    (_, i) => ({
      voices: { 旁白: '轻声' },
      scene: {
        opening: '室内',
        beats: [
          [1, '旁白', '停半拍再开口'],
          [2, i === 1 ? '不应出现在诊断里的名字' : '旁白', '稍稍放慢，听外面的声音'],
        ],
        ending: '留白',
      },
    })
  );
  const failed = await prepare();
  assert.equal(failed.state, 'paused');
  assert.equal(failed.reason, 'INVALID_OUTPUT');
  assert.match(failed.message, /第1段.*第1场原句2.*声源表/);
  const detail = await service.get(workId, episodeId);
  assert.equal(detail.pendingPrepareRun.message, failed.message);
  assert.equal(detail.pendingPrepareRun.completedChunks, 0);
  assert.equal(requests.length, 1);
  const meta = db.prepare("SELECT context_meta_json FROM ai_steps WHERE error_code='INVALID_OUTPUT'").get();
  assert.doesNotMatch(meta.context_meta_json, /不应出现在诊断里的名字|灯灭了|停半拍再开口/);
  assert.equal((await prepare(failed.attempt)).state, 'succeeded');
  assert.equal(requests.length, 2);
  assert.match(requests[1].correction.issue, /第1场原句2.*声源表/);
  assert.equal(requests[1].correction.expectedLineCount, 2);
  const report = await service.readDirectorReport({ workId, episodeId });
  assert.match(report, /超限重做 0 次/u);
  assert.match(report, /已在本地整理场次格式.*按校验反馈续做/u);
  assert.ok(!JSON.stringify(requests[1]).includes('不应出现在诊断里的名字'));
});

for (const [status, reason] of [
  [400, 'CONFIG'],
  [401, 'AUTH'],
]) {
  it('规划第 2 段遇到 HTTP ' + status + ' 后暂停，修正设置后仅续做失败段', async (t) => {
    const lines = Array.from(
      { length: 28 },
      (_, i) => '夜里第' + (i + 1) + '次听见门外传来脚步声我没有开门也没有应声。'
    );
    const { db, requests, prepare, service, workId, episodeId } = await setupPerformance(
      t,
      lines.join('\n'),
      (ctx, i, connection) => {
        const fixed =
          reason === 'CONFIG' ? connection.model === 'fixed' : connection.authorization === 'Bearer sk-fixed';
        if (i > 1 && !fixed) return { status, body: { error: { message: '不要显示的接口原文' } } };
        return {
          voices: { 旁白: '低声' },
          scenes: [
            {
              opening: '听见动静',
              ending: '放低尾音',
              beats: ctx.lines.map(([id]) => [id, '旁白', '听着脚步放轻声音']),
            },
          ],
        };
      },
      'adapt'
    );
    const paused = await prepare();
    assert.equal(paused.state, 'paused');
    assert.equal(paused.reason, reason);
    assert.equal(paused.completedChunks, 1);
    assert.equal(requests.length, 2);
    assert.doesNotMatch(paused.message, /不要显示的接口原文/);
    const settings = new SettingsService(db, plainCodec);
    await settings.apply({
      type: 'updateModel',
      id: settings.read().activeModelId,
      fields: reason === 'CONFIG' ? { model: 'fixed' } : { apiKey: 'sk-fixed' },
    });
    const done = await prepare(paused.attempt);
    assert.equal(done.state, 'succeeded', JSON.stringify(done));
    assert.equal(requests.length, 3);
    assert.deepEqual(requests[2].lines, requests[1].lines);
    assert.equal(requests[2].correction, undefined);
    assert.deepEqual(
      (await service.get(workId, episodeId)).lines.map((line) => line.body),
      lines
    );
  });
}

it('P2 规划中禁止更换引擎，档案变更后旧断点失效且不重发', async (t) => {
  const text = Array(10).fill('窗外有动静，走廊的灯闪烁起来，门后的人半天不作声，也没有离开。').join('\n');
  let signal;
  const gate = new Promise((resolve) => {
    signal = resolve;
  });
  let release;
  const ready = new Promise((resolve) => {
    release = resolve;
  });
  const { db, requests, prepare, workId } = await setupPerformance(t, text, async (ctx, i) => {
    if (i === 2) return { status: 429 };
    signal();
    await ready;
    return {
      voices: { 旁白: '轻柔' },
      scenes: [
        {
          opening: '贴在门后',
          beats: ctx.lines.map(([n]) => [n, '旁白', '听着动静，后半句擦着气息放慢']),
          ending: '静下来',
        },
      ],
    };
  });
  const pending = prepare();
  await gate;
  try {
    await assert.rejects(
      createWorksService(db).configureEngine({ workId, action: 'change', engine: 'qwen', from: 'ark', bindings: [] }),
      /请先完成/
    );
  } finally {
    release();
  }
  const first = await pending;
  assert.equal(first.reason, 'LIMIT');
  db.prepare("UPDATE works SET book_rev=book_rev+1,outline_md='已确认的事实' WHERE id=?").run(workId);
  const result = await prepare(first.attempt);
  assert.equal(result.reason, 'STALE');
  assert.equal(requests.length, 2);
  assert.equal(db.prepare("SELECT state FROM ai_runs WHERE work_id=? AND kind='prepare'").get(workId).state, 'stale');
});
