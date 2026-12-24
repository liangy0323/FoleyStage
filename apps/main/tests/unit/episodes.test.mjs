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
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/core/database.js');
const { createWorksService } = require('../../dist/core/works.js');
const { createEpisodesService } = require('../../dist/core/episodes.js');
const { SettingsService } = require('../../dist/core/settings-service.js');
const { executeTask } = require('../../dist/agent/execute.js');
const { commandSchema } = require('../../dist/agent/protocol.js');

const SHORT_SCRIPT = [
  '旁白：门外响了两下。屋里的人忽然都不说话了。',
  '林夏：你不是说，他今晚不回来吗？',
  '周远：我……我说的是明晚。',
  '林夏：那你躲什么？',
  '周远：我没躲，我在找拖鞋。',
].join('\n');

const plainCodec = {
  encrypt: (value) => Buffer.from(value, 'utf8'),
  decrypt: (value) => Buffer.from(value).toString('utf8'),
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
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const reply = handler(body);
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
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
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
    '旁白：第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着。',
    '林夏：刚才楼上的声音你也听见了吧？',
    '周远：别多想，可能是风把木窗吹响了。',
    '',
    '旁白：第二场门廊突然传来清晰的脚步声，由远及近停在门口。',
    '林夏：这回总不是风声了吧？你到底瞒着我什么事？',
    '周远：先别开门，让我先把这封信收起来再跟你解释。',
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
            body: '第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着。',
            sourceRelation: 'quote',
            sourceQuote: '第一场雨水顺着屋檐落下，屋里只剩一盏台灯亮着。',
            direction: '低缓叙述，带出潮湿安静的雨夜空间感',
          },
          {
            id: 'L02',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '林夏',
            body: '刚才楼上的声音你也听见了吧？',
            sourceRelation: 'quote',
            sourceQuote: '刚才楼上的声音你也听见了吧？',
            direction: '压低声音探询，尾音微紧',
          },
          {
            id: 'L03',
            sceneId: 's1',
            speakerType: 'character',
            speakerName: '周远',
            body: '别多想，可能是风把木窗吹响了。',
            sourceRelation: 'quote',
            sourceQuote: '别多想，可能是风把木窗吹响了。',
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
          body: '第二场门廊突然传来清晰的脚步声，由远及近停在门口。',
          sourceRelation: 'quote',
          sourceQuote: '第二场门廊突然传来清晰的脚步声，由远及近停在门口。',
          direction: '放慢语速刻意停顿，凸显脚步停在门外的压迫感',
        },
        {
          id: 'L02',
          sceneId: 's2',
          speakerType: 'character',
          speakerName: '林夏',
          body: '这回总不是风声了吧？你到底瞒着我什么事？',
          sourceRelation: 'quote',
          sourceQuote: '这回总不是风声了吧？你到底瞒着我什么事？',
          direction: '语气骤然收紧连续追问，重音落在“到底”',
        },
        {
          id: 'L03',
          sceneId: 's2',
          speakerType: 'character',
          speakerName: '周远',
          body: '先别开门，让我先把这封信收起来再跟你解释。',
          sourceRelation: 'quote',
          sourceQuote: '先别开门，让我先把这封信收起来再跟你解释。',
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

  // 只为本集实际发声的旁白和老管家绑定内置音色，保留未出场角色无音色 -> 复检通过且 voiceRequests === 0
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: 'xunanchuan_v3.1' });
  await works.bindCharacterVoice({ workId: work.id, characterId: butler.id, voiceId: 'longanlingxin_v3.1' });

  const checkFinal = await episodes.precheckGenerate(work.id, ep.episodeId);
  assert.equal(checkFinal.ok, true);
  assert.equal(checkFinal.voiceRequests, 0);
  assert.deepEqual(checkFinal.issues, []);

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
