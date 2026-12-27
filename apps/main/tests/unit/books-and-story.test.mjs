import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { createWorksService } = require('../../dist/modules/works/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { executeTask } = require('../../dist/agent/runtime/execute.js');
const { commandSchema } = require('../../dist/agent/runtime/protocol.js');
const { workBookMdPath } = require('../../dist/modules/books/archive.js');
const { cachePreview, clearCache, inspectLocal } = require('../../dist/modules/settings/maintenance.js');
const { storeAudio } = require('../../dist/infrastructure/storage/index.js');

const plainCodec = {
  encrypt: (value) => Buffer.from(value, 'utf8'),
  decrypt: (cipher) => Buffer.from(cipher).toString('utf8'),
};

const setupDb = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-books-unit-'));
  const open = () => {
    initializeDatabase(dir);
    const db = getDatabase();
    db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(dir);
    return db;
  };
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return { dir, open };
};

const setupMockLlmServer = async (t, handler) => {
  const server = http.createServer((req, res) => {
    req.setEncoding('utf8');
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const out = await handler(body, req);
        const text = typeof out === 'string' ? out : JSON.stringify(out);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'x-request-id': 'req-book-mock',
        });
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-book',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: null }],
          })}\n\n`
        );
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl-book',
            object: 'chat.completion.chunk',
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 40, completion_tokens: 60, total_tokens: 100 },
          })}\n\n`
        );
        res.end('data: [DONE]\n\n');
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: String(err) } }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  t.after(() => server.close());
  return `http://127.0.0.1:${addr.port}/v1`;
};

const createInProcessWorkerLauncher = () => () => {
  const emitter = new EventEmitter();
  let controller = null;
  emitter.postMessage = (message) => {
    const parsed = commandSchema.safeParse(message);
    if (!parsed.success) return;
    if (parsed.data.type === 'stop') {
      controller?.abort();
      return;
    }
    if (parsed.data.type === 'start') {
      controller = new AbortController();
      void executeTask(
        parsed.data,
        controller.signal,
        (event) => emitter.emit('message', event),
        async () => ''
      ).then(() => {
        emitter.emit('exit', 0);
      });
    }
  };
  emitter.kill = () => {
    controller?.abort();
    return true;
  };
  return emitter;
};

it('豆包仅在联网简介填档时临时关闭默认思考，原稿和手选档位保持不变', async (t) => {
  const db = setupDb(t).open();
  const settings = new SettingsService(db, plainCodec);
  const bodies = [];
  const baseUrl = await setupMockLlmServer(t, async (body) => {
    bodies.push(body);
    return { profile: { summary: '旧宅里的一场重逢', tone: '悬疑', people: [], notes: '' }, review: '' };
  });
  const model = 'doubao-seed-2-1-pro-260915';
  await settings.apply({
    type: 'updateModel', id: 'doubao',
    fields: { apiKey: 'fixture', model, baseUrl, proxyMode: 'direct', customProxyUrl: '' },
  });
  const works = createWorksService(db, { settings, launchWorker: createInProcessWorkerLauncher() });
  const fill = async (fromLookup) => {
    const result = await works.researchBook({
      operationId: randomUUID(), title: '重逢', author: '作者', providerId: 'doubao',
      manuscript: { text: '旧宅里的一场重逢', outline: '', part: 1, total: 1, fromLookup },
    });
    assert.ok(result.ok, JSON.stringify(result));
  };
  await fill(true);
  assert.equal((await settings.chatConnection('doubao')).effort, null);
  await fill(false);
  await settings.apply({ type: 'setEffort', id: 'doubao', model, effort: 'high' });
  await fill(true);
  assert.deepEqual(bodies.map((b) => b.thinking?.type), ['disabled', undefined, 'enabled']);
  assert.equal(bodies[2].reasoning_effort, 'high');
  assert.ok(bodies.every((b) => b.response_format.type === 'json_object'));
});

it('S7.8 整本导入（192 集预建、仅做首段、跳过后手建再恢复续编号）、联网查书零正文泄露与故事档案副本重建', async (t) => {
  const { dir, open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);
  const capturedContexts = [];

  const baseUrl = await setupMockLlmServer(t, async (body) => {
    const userText = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    const ctx = JSON.parse(userText);
    capturedContexts.push(ctx);

    if ('title' in ctx && 'author' in ctx && !('currentOutlineMd' in ctx)) {
      if (ctx.title === '停摆的钟' && ctx.author === '幕声') {
        return {
          found: true,
          summary: '午夜旧宅里的悬疑室内对峙短剧。',
          outlineMd: '# 《停摆的钟》\n- 背景：旧宅雨夜。\n- 人物：林夏、周远。',
          sourceNote: '根据书名与作者核对的公开资料整理。',
        };
      }
      return {
        found: false,
        summary: '',
        outlineMd: '',
        sourceNote: '未找到该书可靠公开资料，请导入原稿后自动生成档案。',
      };
    }

    if (ctx.source) {
      if (ctx.source.text === '不完整') return { profile: { summary: '缺少人物数组' } };
      return {
        profile: {
          summary: '同事一起查案', tone: '悬疑', notes: '',
          people: [{ name: '小周', gender: '男', age: '', relation: '宋怀昭的同事', evidence: ctx.source.text.slice(0, 32) }],
        },
        review: '小周的年龄尚未交代。',
      };
    }

    if ('currentOutlineMd' in ctx) {
      return {
        reply: '已把悬念提前到开篇第二句，并将整体节奏收紧。',
        draftOutlineMd: `${ctx.currentOutlineMd}\n- 修订：开篇直接抛出钟表停摆线索。`,
      };
    }
    return {};
  });

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: '整本编剧模型',
    fields: { model: 'book-mock', baseUrl, apiKey: 'sk-book', proxyMode: 'direct', customProxyUrl: '' },
  });

  const works = createWorksService(db, {
    lookupBook: async (title, author) => title === '停摆的钟' && author === '幕声' ? {url:'https://openlibrary.org/works/OL1W',excerpt:'停摆的钟'} : null,
    settings,
    launchWorker: createInProcessWorkerLauncher(),
  });
  const episodes = createEpisodesService(db, settings, {
    launchWorker: createInProcessWorkerLauncher(),
  });

  // 1. 联网查书：缺作者被拒；查《停摆的钟》仅发送书名+作者绝不带原稿正文；查未知书不编造
  const noAuthor = await works.researchBook({ operationId: randomUUID(), title: '停摆的钟', author: '' });
  assert.equal(noAuthor.ok, false);
  assert.equal(noAuthor.code, 'VALIDATION');

  const hit = await works.researchBook({ operationId: randomUUID(), title: '停摆的钟', author: '幕声' });
  assert.equal(hit.ok, true);
  assert.equal(hit.found, true);
  assert.deepEqual(Object.keys(capturedContexts[0]).sort(), ['author', 'evidence', 'title']);
  assert.match(hit.sourceNote, /openlibrary/);

  const lookup = { operationId: randomUUID(), title: '停摆的钟', author: '幕声', lookupOnly: true };
  const evidence = await works.researchBook(lookup);
  assert.ok(evidence.ok && evidence.found);
  assert.equal(evidence.summary, '停摆的钟');
  assert.equal(evidence.sourceNote, 'https://openlibrary.org/works/OL1W');
  assert.equal(evidence.usage.calls, 0);
  const mixed = await works.researchBook({ ...lookup, manuscript: { text: '原稿', outline: '', part: 1, total: 1 } });
  assert.equal(mixed.code, 'VALIDATION');
  assert.equal(capturedContexts.length, 1);

  const miss = await works.researchBook({ operationId: randomUUID(), title: '无名孤本', author: '佚名' });
  assert.equal(miss.ok, true);
  assert.equal(miss.found, false);
  assert.equal(miss.outlineMd, '');
  const proposed=await works.researchBook({operationId:randomUUID(),title:'原稿',author:'未署名',manuscript:{text:'小周是宋怀昭的男同事。',outline:'未定',part:1,total:1}});
  assert.ok(proposed.ok&&proposed.found);
  assert.match(proposed.outlineMd, /### 小周\n男 · 宋怀昭的同事/);
  assert.equal(proposed.profile.people[0].age, '');
  assert.match(proposed.sourceNote, /年龄/);
  assert.doesNotMatch(proposed.outlineMd, /年龄/);
  assert.equal(capturedContexts.at(-1).source.text,'小周是宋怀昭的男同事。');
  assert.equal(db.prepare('SELECT count(*) AS n FROM works').get().n,0);
  assert.equal(capturedContexts.length, 2);
  const invalid = await works.researchBook({
    operationId: randomUUID(), title: '原稿', author: '未署名',
    manuscript: { text: '不完整', outline: proposed.outlineMd, part: 2, total: 2 },
  });
  assert.equal(invalid.code, 'INVALID_OUTPUT');
  assert.equal(capturedContexts.at(-1).currentOutlineMd, proposed.outlineMd);

  const large = await works.researchBook({
    operationId: randomUUID(), title: '长篇', author: '未署名',
    manuscript: { text: '云'.repeat(30000), outline: '雨'.repeat(6000), part: 2, total: 2 },
  });
  assert.equal(large.ok, true);
  assert.equal(capturedContexts.at(-1).source.text, '云'.repeat(30000));

  const oversized = await works.researchBook({
    operationId: randomUUID(), title: '长篇', author: '未署名',
    manuscript: { text: '甲'.repeat(30000), outline: '\u0001'.repeat(16000), part: 1, total: 1 },
  });
  assert.equal(oversized.code, 'BUDGET');
  assert.doesNotMatch(oversized.message, /网络/);

  const shortBook = createWorksService(db, {
    settings, launchWorker: () => assert.fail('公开简介过短，不调用模型'),
    lookupBook: async () => ({url: 'https://www.zongheng.com/detail/123', excerpt: '公开短简介'}),
  });
  const brief = await shortBook.researchBook({operationId: randomUUID(), title: '短简介', author: '作者'});
  assert.ok(brief.ok && brief.found);
  assert.equal(brief.summary, '公开短简介');
  assert.equal(brief.usage.calls, 0);

  // 2. 192 项全选预建未开始剧集（含幂等 operationId 防连点、不点亮 activity）
  const parts192 = [];
  let cursor = 0;
  const chunks192 = [];
  for (let i = 1; i <= 192; i++) {
    const seg = `第${i}章 章节${i}\n这是第${i}章的正文内容。\n`;
    chunks192.push(seg);
    parts192.push({ startOffset: cursor, endOffset: cursor + seg.length, title: `第${i}章 章节${i}`, excluded: false });
    cursor += seg.length;
  }
  const body192 = chunks192.join('');
  const op192 = randomUUID();
  const imported192 = await works.importBook({
    operationId: op192,
    work: { speechEngine: 'qwen', title: '百九二章长篇', author: '幕声', outlineMd: hit.outlineMd },
    mode: 'adapt',
    manuscriptText: body192,
    fileName: 'long.txt',
    action: 'confirm',
    parts: parts192,
  });
  const dup192 = await works.importBook({
    operationId: op192,
    work: { speechEngine: 'qwen', title: '百九二章长篇', author: '幕声', outlineMd: hit.outlineMd },
    mode: 'adapt',
    manuscriptText: body192,
    fileName: 'long.txt',
    action: 'confirm',
    parts: parts192,
  });
  assert.equal(dup192.workId, imported192.workId);
  assert.equal(imported192.createdEpisodeIds.length, 192);
  const w192 = await works.get(imported192.workId);
  assert.equal(w192.episodeCount, 192);
  const listed = (await works.list()).find(item => item.id === w192.id);
  assert.equal(listed.episodes.length, 192);
  assert.ok(listed.episodes.every(ep => ep.excerpt === undefined && ep.charCount > 0));
  assert.ok(w192.episodes.every(ep => ep.excerpt.includes('正文内容')));
  assert.equal(w192.episodes.every((e) => e.planned), true);
  assert.equal(db.prepare('SELECT count(*) AS n FROM activity WHERE work_id = ?').get(w192.id).n, 0);

  // 3. 故事档案副本 projects/<workId>/book.md 校验、多轮讨论不改稿、采纳升级 & 删除副本自动恢复
  const bookMdFile = workBookMdPath(dir, w192.id);
  assert.ok(existsSync(bookMdFile));
  assert.ok(readFileSync(bookMdFile, 'utf8').includes('停摆的钟'));

  const discuss = await works.storyDiscuss({
    operationId: randomUUID(),
    workId: w192.id,
    baseBookRev: 1,
    request: '把悬念提前到开篇',
  });
  assert.equal(discuss.state, 'succeeded');
  assert.ok(discuss.draftOutlineMd?.includes('开篇直接抛出钟表停摆线索'));
  // 讨论未采纳时正式档案版本仍为 1
  assert.equal((await works.get(w192.id)).bookRev, 1);

  const accepted = await works.storyAccept({
    workId: w192.id,
    baseBookRev: 1,
    outlineMd: discuss.draftOutlineMd,
  });
  assert.equal(accepted.bookRev, 2);
  assert.ok(readFileSync(bookMdFile, 'utf8').includes('开篇直接抛出钟表停摆线索'));

  // 模拟外部删掉 book.md 副本 -> 再次 get 作品自动按 works.outline_md 无损重建
  unlinkSync(bookMdFile);
  assert.equal(existsSync(bookMdFile), false);
  await works.get(w192.id);
  assert.equal(existsSync(bookMdFile), true);
  assert.ok(readFileSync(bookMdFile, 'utf8').includes('开篇直接抛出钟表停摆线索'));

  // 4. 暂时跳过 -> 0 集待确认 -> 先手动建 1 集 -> 再恢复确认分集 -> 新批次从第 2 集开始且连点幂等不重复（B04 / B07）
  const body3 = '第一章 甲\n内容甲。\n第二章 乙\n内容乙。\n第三章 丙\n内容丙。\n';
  const p0 = body3.indexOf('第二章');
  const p1 = body3.indexOf('第三章');
  const skipped = await works.importBook({
    work: { speechEngine: 'qwen', title: '跳过后恢复剧' },
    mode: 'adapt',
    manuscriptText: body3,
    fileName: 'three.txt',
    action: 'skip',
    parts: [
      { startOffset: 0, endOffset: p0, title: '第一章 甲', excluded: false },
      { startOffset: p0, endOffset: p1, title: '第二章 乙', excluded: false },
      { startOffset: p1, endOffset: body3.length, title: '第三章 丙', excluded: true },
    ],
  });
  assert.equal(skipped.pendingReview, true);
  assert.equal(skipped.createdEpisodeIds.length, 0);
  const wSkip = await works.get(skipped.workId);
  assert.equal(wSkip.episodeCount, 0);
  assert.equal(wSkip.hasPendingManuscript, true);

  // 手动先新建第 1 集
  const manualEp = await episodes.createSingle({
    workId: skipped.workId,
    episodeTitle: '手工番外',
    mode: 'script',
    manuscriptText: '旁白：先手工建一集。',
  });
  assert.equal(manualEp.episodeNumber, 1);

  // 恢复确认分集（连点传入同 operationId）：新批次应从第 2 集起编（共新增 2 集：第 2、3 集）
  const confirmOp = randomUUID();
  const msList = await works.getManuscripts(skipped.workId);
  assert.equal(msList.length, 1);
  const res1 = await works.confirmBookPlan({
    operationId: confirmOp,
    workId: skipped.workId,
    manuscriptId: skipped.manuscriptId,
    parts: msList[0].parts,
  });
  const res2 = await works.confirmBookPlan({
    operationId: confirmOp,
    workId: skipped.workId,
    manuscriptId: skipped.manuscriptId,
    parts: msList[0].parts,
  });
  assert.equal(res1.createdEpisodeIds.length, 2);
  assert.deepEqual(res2.createdEpisodeIds, res1.createdEpisodeIds);
  const wAfterConfirm = await works.get(skipped.workId);
  assert.equal(wAfterConfirm.episodeCount, 3);
  assert.equal(wAfterConfirm.hasPendingManuscript, false);
  assert.deepEqual(
    wAfterConfirm.episodes.map((e) => e.index).sort((a, b) => a - b),
    [1, 2, 3]
  );

  // 5. 未勾选的第 3 章仍保留在原稿目录中，点击可单独建第 4 集；已建集再点返回原集不重复建（B03）
  const ep4 = await works.createEpisodeFromPlan({
    workId: skipped.workId,
    manuscriptId: skipped.manuscriptId,
    startOffset: p1,
  });
  assert.equal(ep4.alreadyExisted, false);
  assert.equal(ep4.episodeNumber, 4);
  const ep4Again = await works.createEpisodeFromPlan({
    workId: skipped.workId,
    manuscriptId: skipped.manuscriptId,
    startOffset: p1,
  });
  assert.equal(ep4Again.alreadyExisted, true);
  assert.equal(ep4Again.episodeId, ep4.episodeId);

  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('S7.9 整本前 3 集采样提取、称呼语精准归属、删除作品隔离与缓存清理保护成片', async (t) => {
  const { dir, open } = setupDb(t);
  const db = open();
  const settings = new SettingsService(db, plainCodec);

  let receivedCastPayload = null;
  const baseUrl = await setupMockLlmServer(t, async (body) => {
    const userText = [...(body.messages ?? [])].reverse().find((m) => m.role === 'user')?.content ?? '';
    const ctx = JSON.parse(userText);

    if ('excerpts' in ctx || 'excerpt' in ctx) {
      receivedCastPayload = ctx;
      return {
        narratorStyle: '沉稳克制的古风奇幻叙事腔',
        narratorVoice:{gender:'male',ageBand:'middle',prompt:'中年男声，胸腔共鸣饱满，尾音舒缓。',preview:'院子里只剩一声叹息，夜色慢慢沉了下来。'},
        candidates: [
          {
            name: '罗一凡',
            roleType: 'lead',
            storyProfile: '专注沉着，做事极有耐心',
            prompt:'青年男声，中音区清亮，轻声咬字利落，尾音短收。',
            preview:'雨露姐，你先别急，这一步快收尾了。',
            aliases: [],
            gender: 'male',
            ageBand: 'young',
            evidence: '“雨露姐……”那罗一凡依旧做着手里的活。',
          },
          {
            name: '雨露',
            roleType: 'supporting',
            storyProfile: '爽朗关照后辈',
            aliases: ['雨露姐'],
            gender: 'female',
            ageBand: 'young',
            evidence: '被罗一凡称作“雨露姐”',
          },
        ],
      };
    }

    // 模拟真实《重生之魂印天下》称呼语归属：叫“雨露姐”的是罗一凡，后续叙述归旁白
    return {
      openingOutline: null,
      directorIntro: '严格区分称呼语与叙述句。',
      scenes: [{ id: 's1', direction: '日常对话自然平稳' }],
      lines: [
        {
          id: 'L01',
          sceneId: 's1',
          speakerType: 'character',
          speakerName: '罗一凡',
          body: '雨露姐，你先别急，这一步快收尾了。',
          sourceQuote: '“雨露姐，你先别急，这一步快收尾了。”',
          direction: '头也不抬地温和安抚，语速稳健',
        },
        {
          id: 'L02',
          sceneId: 's1',
          speakerType: 'narrator',
          speakerName: '旁白',
          body: '那罗一凡依旧做着手里的活，半点没有慌乱。',
          sourceQuote: '那罗一凡依旧做着手里的活，半点没有慌乱。',
          direction: '沉稳平叙，带出人物定力',
        },
      ],
      segments: [{ id: 'seg1', lineIds: ['L01', 'L02'], reason: '对话接叙述' }],
      soundCues: [],
    };
  });

  settings.apply({
    type: 'addModel',
    provider: 'custom',
    label: 'S79模型',
    fields: { model: 's79-mock', baseUrl, apiKey: 'sk-s79', proxyMode: 'direct', customProxyUrl: '' },
  });

  const works = createWorksService(db, { settings, launchWorker: createInProcessWorkerLauncher() });
  const episodes = createEpisodesService(db, settings, { launchWorker: createInProcessWorkerLauncher() });

  // 1. 传入 4 段超 5000 字采样 -> 服务端强制裁剪为前 3 集各最多 4,000 字，并附带档案摘要
  const castRes = await episodes.extractCast({
    operationId: randomUUID(),
    workTitle: '重生之魂印天下',
    mode: 'adapt',
    excerpts: ['甲'.repeat(5000), '乙'.repeat(5000), '丙'.repeat(5000), '丁'.repeat(5000)],
    outlineMd: '# 魂印世界\n主角罗一凡重生修行。' + '其余设定。'.repeat(3000),
  });
  assert.equal(castRes.ok, true, JSON.stringify(castRes));
  assert.equal(receivedCastPayload.excerpts.length, 3);
  for (const ex of receivedCastPayload.excerpts) {
    assert.equal(ex.length, 4000);
  }
  assert.ok(receivedCastPayload.storyOutline.includes('罗一凡'));
  assert.ok(receivedCastPayload.storyOutline.length <= 2500, '长档案仍按选角上下文预算发送');

  // 2. 整本预建两部同名剧，只选第 2 集开始制作，校验称呼语归属与原稿/旧集不变
  const body = '第一章 初醒\n旧章内容。\n第二章 坊间\n“雨露姐，你先别急，这一步快收尾了。”那罗一凡依旧做着手里的活，半点没有慌乱。\n';
  const splitIdx = body.indexOf('第二章');
  const imported = await works.importBook({
    work: { speechEngine: 'qwen', title: '重生之魂印天下', outlineMd: '# 魂印世界\n主角罗一凡。' },
    mode: 'adapt',
    manuscriptText: body,
    action: 'confirm',
    parts: [
      { startOffset: 0, endOffset: splitIdx, title: '第一章 初醒', excluded: false },
      { startOffset: splitIdx, endOffset: body.length, title: '第二章 坊间', excluded: false },
    ],
    cast: [
      { name: '旁白', roleType: 'narrator', storyProfile: castRes.narratorStyle,...castRes.narrator },
      ...castRes.candidates.map((c) => ({
        name: c.name,
        roleType: c.roleType,
        storyProfile: c.storyProfile,
        voiceAdvice:c.voiceAdvice,
        aliases: c.aliases,
      })),
    ],
  });
  const twinWork = await works.create({ speechEngine: 'qwen', title: '重生之魂印天下' });

  const ep2Id = imported.createdEpisodeIds[1];
  const prep = await episodes.prepare({ compactPlan: false, operationId: randomUUID(), workId: imported.workId, episodeId: ep2Id }, () => {});
  assert.equal(prep.state, 'succeeded');

  const d2 = await episodes.get(imported.workId, ep2Id);
  const luoChar = d2.work.characters.find((c) => c.name === '罗一凡');
  assert.ok(luoChar);
  assert.equal(luoChar.voiceAdvice.prompt, '青年男声，中音区清亮，轻声咬字利落，尾音短收。');
  assert.equal(luoChar.voiceAdvice.usedOutline,true);
  assert.notEqual(luoChar.voiceAdvice.prompt,luoChar.storyProfile);
  const narrator=d2.work.characters.find(c=>c.roleType==='narrator');
  assert.equal(narrator.gender,'male');
  assert.equal(narrator.ageBand,'middle');
  assert.equal(narrator.voiceAdvice.preview,castRes.narrator.voiceAdvice.preview);
  // 关键回归：叫“雨露姐”的那句归罗一凡，后续“那罗一凡依旧做着……”归旁白！
  assert.equal(d2.lines[0].characterId, luoChar.id);
  assert.equal(d2.lines[1].characterId, 'narrator');
  // 第 1 集仍为未开始状态，未受第 2 集影响
  const ep1After = (await works.get(imported.workId)).episodes.find((e) => e.id === imported.createdEpisodeIds[0]);
  assert.equal(ep1After.status, 'planned');

  // 3. 缓存清理保护成片：同时有内置试听缓存和受管成片 WAV，清理缓存只清预览、成片纹丝不动
  db.prepare(
    "INSERT OR IGNORE INTO voices(id, kind, name, model, remote_id, version, created_at) VALUES ('v-builtin-cache', 'builtin', '测试内置', 'qwen', 'r1', '1', 0)"
  ).run();
  await cachePreview(dir, 'v-builtin-cache', Buffer.from('RIFFpreview'));
  const mixAssetId = await storeAudio(dir ? db : db, dir, 'projects/mixes/ep-test', Buffer.from('RIFFmasterdata'), 'wav');
  const mixRel = db.prepare('SELECT relative_path FROM assets WHERE id = ?').get(mixAssetId).relative_path;
  const mixFull = path.join(dir, mixRel);
  const externalExport = path.join(dir, 'external-keep.wav');
  writeFileSync(externalExport, 'export-keep');

  const insp = await inspectLocal(db);
  assert.ok(insp.cacheBytes > 0);
  const freed = await clearCache(db, insp.cacheRevision);
  assert.ok(freed > 0);
  assert.equal(existsSync(mixFull), true, '清理缓存绝不能误删受管成片');
  assert.equal(existsSync(externalExport), true, '清理缓存绝不能影响外部导出文件');

  // 4. 删除作品隔离：删除整本作品后，同名另一部作品与外部导出文件完好保留，被删作品 book.md 清理
  const deletedBookMd = workBookMdPath(dir, imported.workId);
  assert.equal(existsSync(deletedBookMd), true);
  await works.delete(imported.workId);
  assert.equal(existsSync(deletedBookMd), false);
  assert.equal(await works.get(imported.workId), null);
  assert.notEqual(await works.get(twinWork.id), null, '同名另一部作品必须完整保留');
  assert.equal(existsSync(externalExport), true, '外部导出文件必须完整保留');
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('查书只采信标题和作者都吻合、有摘要的公开书目，来源由书目编号生成', () => {
  const {matchPublishedBook} = require('../../dist/modules/books/search.js');
  const serial = {bookId:123,name:'<font color="red">旧</font>钟',authorName:'小舟',description:'简短介绍'};
  const data = {code:0,data:{datas:{list:[serial]}}};
  assert.deepEqual(matchPublishedBook(data, '《旧钟》','小舟'),{url:'https://www.zongheng.com/detail/123',excerpt:'简短介绍'});
  assert.equal(matchPublishedBook(data, '旧钟','另一人'),null);
  assert.equal(matchPublishedBook(data, '旧钟续','小舟'),null);
  const item = {id:'ABC_1',volumeInfo:{title:'《旧钟》',authors:['小舟'],description:'深夜，一座无人居住的钟楼突然响起报时声。守门人决定走上楼梯一探究竟。'}};
  assert.equal(matchPublishedBook({items:[item]},'旧钟','同名作者'),null);
  assert.equal(matchPublishedBook({items:[item]},'旧钟','小舟').url,'https://books.google.com/books?id=ABC_1');
  assert.equal(matchPublishedBook({items:[{...item,id:'../unexpected'}]},'旧钟','小舟'),null);
});
