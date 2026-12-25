import { seedLegacyVoice } from '../legacy-voice.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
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
  db.prepare('UPDATE characters SET voice_id=? WHERE work_id=? AND id=?').run(voiceId,workId,characterId);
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
      const reply = await handler(body);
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
    work: { title: '停摆的钟', author: '幕声', defaultMode: 'script' },
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText: SHORT_SCRIPT,
  });
  const repeated = await episodes.createSingle({
    operationId: opId,
    work: { title: '停摆的钟', author: '幕声', defaultMode: 'script' },
    episodeTitle: '午夜敲门',
    mode: 'script',
    manuscriptText: SHORT_SCRIPT,
  });
  assert.equal(repeated.workId, created.workId);
  assert.equal(repeated.episodeId, created.episodeId);

  // 2. 未配置模型时尝试准备：必须暂停提示 CONFIG 且完整保留原稿，零模型调用
  const noModelResult = await episodes.prepare(
    { operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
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
    { operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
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
  assert.equal(detail1?.work.characters.every((c) => c.voiceId === null), true);
  assert.equal(detail1?.soundCues.length, 2);
  assert.equal(detail1?.segments.length, 2);
  assert.equal(detail1?.work.bookRev, 1);
  assert.match(detail1?.work.outlineMd ?? '', /门外响起两下敲门声/);

  // 4. 已有剧本时再次调用 prepare（重开继续制作）：直接恢复已有版本，绝不再次调用模型（D1）
  const resumeExisting = await episodes.prepare(
    { operationId: randomUUID(), workId: created.workId, episodeId: created.episodeId },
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
    { operationId: randomUUID(), workId: created.workId, episodeId: ep2.episodeId },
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
    work: { title: '两场测试剧', defaultMode: 'script' },
    mode: 'script',
    manuscriptText: longText,
  });

  const runOp = randomUUID();
  // 第 1 次尝试：chunk-0 通过并存断点，chunk-1 因漏场被拦截，绝不发布残缺剧本
  const firstTry = await episodes.prepare(
    { operationId: runOp, workId: created.workId, episodeId: created.episodeId },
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
    { operationId: runOp, workId: created.workId, episodeId: created.episodeId, resumeAttempt: firstTry.attempt },
    () => {}
  );
  assert.equal(secondTry.state, 'paused');
  assert.equal(secondTry.reason, 'LIMIT');
  assert.equal(chunk0Calls, 1); // 证明 chunk-0 未重复调用！

  // 第 3 次重试：仅补 chunk-1，完整发布 6 句剧本
  const thirdTry = await episodes.prepare(
    { operationId: runOp, workId: created.workId, episodeId: created.episodeId, resumeAttempt: secondTry.attempt },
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
  const work = await works.create({ title: '书房密谈' });
  await works.saveCharacter({ workId: work.id, name: '未出场角色', roleType: 'supporting' });

  const ep = await episodes.createSingle({
    workId: work.id,
    episodeTitle: '来客',
    mode: 'script',
    manuscriptText: '书房的门半掩着。\n东西带来了吗？\n别让我等太久。',
  });

  const prep = await episodes.prepare(
    { operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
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
  assert.equal(
    db.prepare('SELECT count(*) AS n FROM character_aliases WHERE work_id = ?').get(work.id).n,
    0
  );

  // 补齐 L03 演播指导 -> 发布 script_rev=4，并记入 manual_fields
  const d4 = await episodes.updateLine({
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 3,
    lineId: d3.lines[2].id,
    direction: '收紧尾音，带一点催促和压迫感',
  });
  assert.equal(d4.episode.scriptRev, 4);
  assert.deepEqual(d4.lines[2].manualFields, ['direction']);

  // 只为本集实际发声的旁白和老管家绑定内置音色，未获参考授权的声音必须在复检时提示，未出场角色不受影响
  seedUnavailable(db, work.id, 'narrator', 'xunanchuan_v3.1');
  seedUnavailable(db, work.id, butler.id, 'longanlingxin_v3.1');

  const checkFinal = await episodes.precheckGenerate(work.id, ep.episodeId);
  assert.equal(checkFinal.ok, false);
  assert.equal(checkFinal.voiceRequests, 0);
  assert.deepEqual(new Set(checkFinal.issues.map(i => i.characterId)), new Set(['narrator', butler.id]));
  assert.ok(checkFinal.issues.every(i => i.kind === 'unavailable'));

  // 关库重开后校验所有剧本版本、手改指导与绑定完整持久化
  closeDatabase();
  const reopened = open();
  const reopenedEpisodes = createEpisodesService(reopened, new SettingsService(reopened, plainCodec), {
    launchWorker: createInProcessWorkerLauncher(),
  });
  const persisted = await reopenedEpisodes.get(work.id, ep.episodeId);
  assert.equal(persisted?.episode.scriptRev, 4);
  assert.equal(persisted?.lines[2].direction, '收紧尾音，带一点催促和压迫感');
  assert.deepEqual(persisted?.lines[2].manualFields, ['direction']);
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
          {id:'cue1',kind:'sfx',label:'敲门',startLineId:'L01'},
          {id:'cue2',kind:'bgm',label:'低弦',startLineId:'L01',endLineId:'L03',playMode:'loop'},
        ],
      };
    }

    if (ctx.authorRequest === '去掉配乐，保留敲门声') {
      const cue = ctx.soundCues.find(c => c.kind === 'bgm');
      return {mode:'propose', reply:'只移除低弦。',proposal:{reason:'留白',soundChanges:[{cueId:cue.cueId,remove:true}]}};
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

  const work = await works.create({ title: '停摆的钟' });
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
    { operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId },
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
  const staleSelection = await episodes.directorDiscuss({
    operationId: randomUUID(),workId:work.id,episodeId:ep.episodeId,baseScriptRev:2,
    request:'只调整选中句',selectedLineIds:['removed-line'],
  },()=>{});
  assert.equal(staleSelection.state,'stale');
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
  assert.equal(db.prepare('SELECT updated_at FROM works WHERE id = ?').get(work.id).updated_at, workUpdatedBeforeDiscuss);

  // 2. 停止保护：中途停止返回 cancelled，不新增 conversation、不改剧本
  mode = 'slow';
  const earlyId = randomUUID();
  const early = episodes.directorDiscuss({
    operationId: earlyId,
    workId: work.id,
    episodeId: ep.episodeId,
    baseScriptRev: 2,
    request: '立即停止，不发起模型请求',
    selectedLineIds: [l3Id],
  }, () => {});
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
  const options = {workId: work.id, episodeId: ep.episodeId,baseScriptRev:5};
  const music = await reopenedEpisodes.directorDiscuss({...options,operationId:randomUUID(),selectedLineIds:[],request:'去掉配乐，保留敲门声'},()=>{});
  assert.equal(music.state,'succeeded');
  assert.equal(music.proposal.soundChanges.length,1);
  assert.deepEqual(music.proposal.rerecordSegmentIds,[]);
  assert.equal((await reopenedEpisodes.get(work.id,ep.episodeId)).soundCues.length,2);
  const updated = await reopenedEpisodes.directorAccept({...options,proposalId:music.proposal.id,changes:[],
    soundChanges:music.proposal.soundChanges.map(({cueId,remove})=>({cueId,remove}))});
  assert.deepEqual(updated.detail.soundCues.map(c=>c.kind),['sfx']);
  assert.deepEqual(updated.detail.lines,persisted.lines);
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
    scenes: [{ id: 's1', context: '午夜旧宅客厅', listener: '听者在桌边', turningPoint:'一声闷响打断对话', direction: '压低声线克制节奏' }],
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
        listeners: ['周远'], intent:'逼他开口', gapAfterMs:350,
        trigger:{kind:'event', context:'听见门把转动'},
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
  const work = await works.create({ title: '停摆的钟' });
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
  assert.equal((await episodes.prepare({ operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId }, () => {})).state, 'succeeded');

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
  assert.equal(normalEpSvc.cancelTrialQuote({ workId: work.id, episodeId: ep.episodeId, quoteId: cancelledPlan.quoteId }), true);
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
  for (const phrase of ['听者在桌边','一声闷响打断对话','说给周远听','逼他开口','听见门把转动','0.35秒']) {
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
    { id: 'L06', position: 6, sceneId: 's1', characterId: 'narrator', body: '门外忽然传来两下敲门。', gapAfterMs: null },
    { id: 'L07', position: 7, sceneId: 's1', characterId: 'lin', body: '别出声。', gapAfterMs: null },
  ];
  const segments = [
    { id: 's1', firstLineId: 'L01', lastLineId: 'L01', firstPosition: 1, lastPosition: 1, lineIds: ['L01'] },
    { id: 's2', firstLineId: 'L02', lastLineId: 'L05', firstPosition: 2, lastPosition: 5, lineIds: ['L02', 'L03', 'L04', 'L05'] },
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
  const work = await works.create({ title: '停摆的钟' });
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
  const prep = await episodes.prepare({ operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId }, () => {});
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
  const ids = {workId:work.id,episodeId:ep.episodeId};
  const pending = (await episodes.get(work.id,ep.episodeId)).recovery[0];
  assert.equal(pending.state, 'unknown');
  const cleared = await episodes.recover({...ids,action:'acknowledge',requestId:pending.requestId});
  assert.equal(cleared.recovery.length,0);
  assert.equal(postCount,4);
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
  const retry = (await episodes.get(work.id,ep.episodeId)).recovery[0];
  assert.equal(retry.downloadable,true);
  behavior = 'ok';
  const restarted = makeEpisodes();
  const resumed = await restarted.recover({...ids,action:'download',requestId:retry.requestId});
  assert.equal(resumed.recovery.length,0);
  assert.equal(postCount,5);
  const rerecordDone = await restarted.confirmEpisodeProduce({...ids,mode:'remix_only',baseScriptRev:editedLine3b.episode.scriptRev},()=>{});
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

  const restored = await episodes.recover({...ids, action:'restore',baseScriptRev:removedBgm.detail.episode.scriptRev, baseMixRev:3,mixRev:1});
  assert.equal(restored.episode.mixRev,1);
  assert.equal(restored.mixes.length,3);
  assert.equal(postCount,postsBeforeRemix);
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
    { id: 'L01', position: 1, sceneId: 's1', characterId: 'narrator', publicName: '旁白', body: '门外静了一瞬。', gapAfterMs: null },
    { id: 'L02', position: 2, sceneId: 's1', characterId: 'lin', publicName: '林夏', body: '你不是说他今晚不回来吗？', gapAfterMs: null },
    { id: 'L03', position: 3, sceneId: 's1', characterId: 'zhou', publicName: '周远', body: '我说的是明晚。', gapAfterMs: null },
    { id: 'L04', position: 4, sceneId: 's1', characterId: 'lin', publicName: '林夏', body: '那你躲什么？', gapAfterMs: null },
    { id: 'L05', position: 5, sceneId: 's1', characterId: 'zhou', publicName: '周远', body: '我在找拖鞋。', gapAfterMs: null },
    { id: 'L06', position: 6, sceneId: 's1', characterId: 'narrator', publicName: '旁白', body: '门外忽然传来两下敲门。', gapAfterMs: null },
    { id: 'L07', position: 7, sceneId: 's1', characterId: 'lin', publicName: '林夏', body: '爸？', gapAfterMs: null },
  ];
  const clockSegs = [
    { id: 's1', firstLineId: 'L01', lastLineId: 'L01', firstPosition: 1, lastPosition: 1, lineIds: ['L01'] },
    { id: 's2', firstLineId: 'L02', lastLineId: 'L05', firstPosition: 2, lastPosition: 5, lineIds: ['L02', 'L03', 'L04', 'L05'] },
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
      { id: 'L01', sceneId: 's1', speakerType: 'narrator', speakerName: '旁白', body: '门外响了两下。', sourceQuote: '门外响了两下。', direction: '低缓起句' },
      { id: 'L02', sceneId: 's1', speakerType: 'character', speakerName: '林夏', body: '你不是说他不回来吗？', sourceQuote: '你不是说他不回来吗？', direction: '压低声线追问' },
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
  const work = await works.create({ title: '停摆的钟' });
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
  await episodes.prepare({ operationId: randomUUID(), workId: work.id, episodeId: ep.episodeId }, () => {});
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
  const stemWavs = expStems.exportRecord.files.filter((f) => f.type !== 'lrc').map((f) => waveInfo(readFileSync(f.fullPath)));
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
  const {open} = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const noise = '宝  書 網 ｗ Ｗ w . sample ⑹。ＣＯＭ\r\n[奇\x60书\x60网]2012-5-1310:40:07字数：8079\r\n';
  const ambiguous = '夜读书屋 敬请关注';
  const text = noise + ambiguous + '\r\n' + '他说：“去 www.test.cn 看看。”\r\n' + Array.from({length:60},(_,i)=>'夜晚第'+i+'次吹起了北风，门外的风声渐渐大了起来。').join('\r\n');
  const {cleanManuscript} = require('@foleystage/shared');
  const clean = cleanManuscript(text);
  assert.equal(clean.removed,2);
  assert.equal(cleanManuscript('寶  書   網  Ｗ  ω  Ｗ . Ｂ  ā  ο  s Η μ  ⑥ .  ℃ Ο   m').removed,1);
  assert.equal(cleanManuscript('本书由父亲留给我。\n请记住我们的誓言。').removed,0);
  assert.equal(clean.text.indexOf('他说'),text.indexOf('他说'));
  assert.deepEqual(clean.candidates,[ambiguous]);
  const sent = [];
  let reviews = 0;
  const baseUrl = await setupMockLlmServer(t,body=>{
    const ctx = JSON.parse(body.messages.at(-1).content);
    if (!ctx.manuscriptChunk) {
      reviews++;
      return {remove:[0]};
    }
    const raw = ctx.manuscriptChunk;
    sent.push(raw);
    if (sent.length===1) return {cutOff:true};
    if (sent.length===3) return {status:429};
    const lines = raw.split(/\r?\n/).filter(Boolean).map((body,i)=>({id:'l'+i,sceneId:'s',speakerType:'narrator',body,sourceQuote:body,direction:'语速平缓'}));
    return {scenes:[{id:'s',direction:'轻声讲述'}],lines,
      segments:[{id:'p',lineIds:lines.map(line=>line.id),reason:'旁白'}],soundCues:[]};
  });
  settings.apply({type:'addModel',provider:'custom',label:'清洗测试',fields:{model:'mock',baseUrl,apiKey:'sk-test',proxyMode:'direct',customProxyUrl:''}});
  const service = database => createEpisodesService(database, new SettingsService(database, plainCodec), {launchWorker:createInProcessWorkerLauncher()});
  const episodes = service(db);
  const created = await episodes.createSingle({work:{title:'北风',defaultMode:'faithful'},mode:'faithful',manuscriptText:text});
  const request = {operationId:randomUUID(),workId:created.workId,episodeId:created.episodeId};
  const first = await episodes.prepare(request,()=>{});
  assert.equal(first.reason,'LIMIT',JSON.stringify(first));
  assert.equal(first.completedChunks,1);
  assert.ok(sent[1].length < sent[0].length);
  closeDatabase();
  const again = service(open());
  const done = await again.prepare({...request,resumeAttempt:first.attempt},()=>{});
  assert.equal(done.state,'succeeded',JSON.stringify(done));
  assert.equal(reviews,1);
  assert.equal(done.usage.calls,sent.length+reviews);
  assert.equal(sent.filter(chunk=>chunk===sent[1]).length,1);
  assert.equal(sent[2],sent[3]);
  assert.ok(sent.every(chunk=>!chunk.includes('书屋')&&!chunk.includes('字数')));
  const detail = await again.get(created.workId,created.episodeId);
  assert.ok(detail.lines[0].body.includes('www.test.cn'));
  assert.equal(detail.lines.map(l=>l.body).join('').replace(/\s+/g,''),text.slice(text.indexOf('他说')).replace(/\s+/g,''));
});

it('段内增量只展示完成的台词，跨块转义、嵌套、重复和缩段重启',()=>{
 const {createLinePreview}=require('../../dist/modules/director/prepare-preview.js');
 const feed=createLinePreview();
 const line={id:'1',speakerType:'character',speakerName:'阿云',body:'他说"}]"，我不相信。',trigger:{context:'[]'}};
 const text=JSON.stringify({lines:[line,line,{id:'2',speakerType:'narrator',body:'推开门。'}],segments:[line]});
 let prev;
 for(const ch of text){
   const now=feed(ch);
   if(now?.count===1) assert.deepEqual(now,{count:1,speaker:'阿云',excerpt:line.body});
   if(now) prev=now;
 }
 assert.deepEqual(prev,{count:2,speaker:'旁白',excerpt:'推开门。'});
 assert.equal(createLinePreview()(text.slice(0,30)),undefined);
});
it('四声自然切分、同声复用、锁定边界与时长检查',()=>{
 const {planBoundaries,fitSegments}=require('../../dist/modules/production/segment-limits.js');
 const lines=Array.from('abcdabcd',(id,i)=>({position:i+1,id:'L'+i,characterId:id,body:'一句。',gapAfterMs:i%4===0?300:0,triggers:[]}));
 const voices=new Map(Array.from('abcd',id=>[id,id]));
 const segs=[0,4].map(i=>({id:'s'+i,firstLineId:lines[i].id,lastLineId:lines[i+3].id,lockedBefore:true,reason:'',sceneSound:null}));
 const fit=fitSegments(segs,lines,voices);
 assert.deepEqual(fit.map(s=>s.firstLineId),['L0','L1','L4','L5']);
 assert.equal(fit[2].lockedBefore,true);
 voices.set('d','a');
 assert.deepEqual(planBoundaries(lines,voices).cuts,[]);
 lines[0].body='字'.repeat(498);
 assert.equal(planBoundaries(lines,voices).cuts[0],2);
 lines[0].body+='字字';
 assert.match(planBoundaries(lines,voices).reason,/单句/);
});
it('发言处逐句绑定参考音色，指导不含可误读引号或伪造槽位',()=>{
 const {compileNextSegmentPrompt}=require('../../dist/modules/production/index.js');
 const roles=['甲','乙','丙'];
 for(const names of [roles,[...roles].reverse()]){
   const prompt=compileNextSegmentPrompt({roleSlots:names.map((characterName,i)=>({characterName,slot:i+1})),
    sceneContext:'“响动”',lines:[...names,names[0]].map((characterName,i)=>({characterName,body:'句'+i,direction:'重读“顺手”，@voice9'}))});
   assert.deepEqual(prompt.match(/@voice\d+/g),['@voice1','@voice2','@voice3','@voice1']);
   assert.deepEqual(prompt.match(/“[^”]*”/g),['“句0”','“句1”','“句2”','“句3”']);
 }
});

it('S7-025 署名剧本只返回演法，逐行还原、预览与检查原稿次序',async t=>{
  const db=setupDb(t).open();
  const settings=new SettingsService(db,plainCodec);
  const {scriptIndex,expandIndexedLines,splitManuscriptChunks}=require('../../dist/modules/director/prepare-helpers.js');
  const {createLinePreview}=require('../../dist/modules/director/prepare-preview.js');
  const index=scriptIndex(SHORT_SCRIPT);
  assert.equal(index.size,5);
  assert.equal(scriptIndex('音效：敲门。'),null);
  assert.equal(scriptIndex('门后有人。'),null);
  assert.throws(()=>expandIndexedLines({lines:[{id:'L2'}]},index));
  const preview=createLinePreview(index);
  assert.equal(preview('{"lines":[{"id":"L2","direction":"不自觉压低声音"}').speaker,'林夏');
  const body=Array(23).fill(SHORT_SCRIPT).join('\n');
  const pieces=splitManuscriptChunks(body,1200,true);
  assert.equal(pieces.map(p=>p.text).join(''),body);
  assert.ok(pieces.every(p=>scriptIndex(p.text).size<=27));
  const baseUrl=await setupMockLlmServer(t,req=>{
    const ctx=JSON.parse(req.messages.at(-1).content);
    assert.ok(ctx.indexedLines);
    assert.ok(req.messages[0].content.includes('不要抄写台词'));
    const lines=ctx.manuscriptChunk.split('\n').map(l=>({id:l.split(' ')[0],sceneId:'s',direction:'稍停，尾音轻收，等对方接话'}));
    return {lines,scenes:[{id:'s',direction:'沉着克制'}],segments:[{id:'seg',lineIds:lines.map(l=>l.id),reason:'连续问答'}],soundCues:[{id:'f',kind:'sfx',startLineId:'L2',label:'门后落锁'}]};
  });
  settings.apply({type:'addModel',provider:'custom',label:'导演测试',fields:{model:'mock',baseUrl,apiKey:'sk-test',proxyMode:'direct',customProxyUrl:''}});
  const service=createEpisodesService(db,settings,{launchWorker:createInProcessWorkerLauncher()});
  const {workId,episodeId}=await service.createSingle({work:{title:'停摆',defaultMode:'script'},mode:'script',manuscriptText:SHORT_SCRIPT});
  const result=await service.prepare({workId,episodeId,operationId:randomUUID()},()=>{});
  assert.equal(result.state,'succeeded',JSON.stringify(result));
  const detail=await service.get(workId,episodeId);
  assert.deepEqual(detail.lines.map(l=>l.body),[...index.values()].map(l=>l.body));
  assert.equal(detail.soundCues[0].startLineId,detail.lines[1].id);
  const scope={workId,episodeId,baseScriptRev:detail.episode.scriptRev};
  await assert.rejects(service.skipPendingCues({...scope,generateCueIds:['missing']}));
  await service.skipPendingCues({...scope,generateCueIds:[detail.soundCues[0].id]});
  assert.equal((await service.get(workId,episodeId)).soundCues[0].autoGenerate,true);
  const checkpoint=JSON.parse(db.prepare("SELECT checkpoint_json FROM ai_steps WHERE kind='checkpoint'").get().checkpoint_json);
  assert.ok(checkpoint.indexed&&checkpoint.firstResponseMs!==null&&checkpoint.firstLineMs!==null);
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
      work: { title: '门外', defaultMode: 'adapt' },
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
        work: { title: '敲门', defaultMode: 'adapt' },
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
