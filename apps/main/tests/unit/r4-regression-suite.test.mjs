/**
 * R4 十大核心回归案例套件（严格对应任务单第八节与 docs/local-plan.md 第四章第 3 节）：
 *  1. 男青年角色被错误配置为女声
 *  2. 导航电子女声与男主连续对话时参考音映射错误（含同名不同 characterId 隔离）
 *  3. 单段超过引擎允许的参考音数量（>3 种参考音色或 >120s）
 *  4. 十处独立音效全部选择 AI 生成
 *  5. 先试制其中两处，再移除一处，整集只新增七处
 *  6. 已有回执但下载失败
 *  7. 请求结果未知时禁止自动重新计费
 *  8. 切换页面后重新连接制作任务
 *  9. 应用重启后恢复持久化状态
 * 10. 制作期间修改角色绑定导致已确认范围变化
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { compileVoiceDesignPrompt, detectVoicePromptConflict } from '@foleystage/shared';

const require = createRequire(import.meta.url);
const {
  initializeDatabase,
  getDatabase,
  closeDatabase,
  transaction,
} = require('../../dist/infrastructure/database/index.js');
const { createWorksService } = require('../../dist/modules/works/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { compileNextSegmentPrompt, planBoundaries } = require('../../dist/modules/production/index.js');
const { SpeechService } = require('../../dist/modules/voices/service.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
const { PLUS } = require('../../dist/modules/voices/qwen.js');

const plainCodec = {
  encrypt: async (v) => Buffer.from(v, 'utf8'),
  decrypt: async (v) => Buffer.from(v).toString('utf8'),
};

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

const waitForSettled = (episodes, jobId, timeoutMs = 15000) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timeout waiting for job ${jobId} to settle`));
    }, timeoutMs);
    const check = () => {
      const snap = episodes.getProductionJob(jobId);
      if (snap && !['planned', 'running_sfx', 'verifying_scope', 'running_speech', 'mixing'].includes(snap.state)) {
        clearTimeout(timer);
        off();
        resolve(snap);
        return true;
      }
      return false;
    };
    const off = episodes.subscribeProductionJobEvents((ev) => {
      if (ev.snapshot.jobId !== jobId) return;
      if (ev.type === 'settled') {
        clearTimeout(timer);
        off();
        resolve(ev.snapshot);
      }
    });
    check();
  });

const setupIsolated = async (t) => {
  closeDatabase();
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-r4-reg-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  initializeDatabase(dir);
  const db = getDatabase();
  const root = path.join(dir, 'workroot');
  db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);
  const settings = new SettingsService(db, plainCodec);
  const workspaceId = 'ws-r4-reg';
  await settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId, apiKey: 'sk-r4-isolated-mock', proxyMode: 'direct', customProxyUrl: '' },
  });
  return { dir, root, db, settings, workspaceId };
};

const seedVoice = async (db, root, { workspaceId, name, gender, ageBand, wav }) => {
  const jobId = randomUUID();
  const voiceId = randomUUID();
  const now = Date.now();
  const assetId = await storeAudio(db, root, `voices/${jobId}`, wav, 'wav');
  transaction(db, () => {
    db.prepare(
      `INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, expires_at, created_at, estimated_micros)
       VALUES (?, 'design', ?, ?, ?, '{"schemaVersion":1}', ?, ?, 0)`
    ).run(jobId, workspaceId, PLUS, `h-${jobId}`, now + 600_000, now);
    db.prepare("UPDATE generation_jobs SET approved_at = ?, state = 'sending' WHERE id = ?").run(now, jobId);
    db.prepare(
      "UPDATE generation_jobs SET state = 'received', provider_request_id = ?, remote_id = ? WHERE id = ?"
    ).run(`req-${jobId}`, `remote-${jobId}`, jobId);
    db.prepare(`UPDATE generation_jobs SET state = 'ready', result_asset_id = ?, receipt_json = ? WHERE id = ?`).run(
      assetId,
      JSON.stringify({ durationMs: 2000 }),
      jobId
    );
    db.prepare(
      `INSERT INTO voices(id, kind, name, workspace_id, model, remote_id, version, gender, age_band, style, sample_asset_id, created_at, original_prompt, preview_text, job_id)
       VALUES (?, 'designed', ?, ?, ?, ?, '1', ?, ?, '', ?, ?, '稳定测试声线', '这是一段超过十五字的隔离测试试镜台词。', ?)`
    ).run(voiceId, name, workspaceId, PLUS, `remote-${jobId}`, gender, ageBand, assetId, now, jobId);
    db.prepare(
      `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
       VALUES (?, ?, ?, 2000, ?, 'audio/wav', 'design', ?)`
    ).run(`ref-${voiceId}`, voiceId, assetId, wav.length, `generation_jobs/${jobId}`);
  });
  return voiceId;
};

const seedTenCueEpisode = (db, { workId, episodeId, charIds, cueCount = 10, autoGenerate = false }) => {
  const now = Date.now();
  const msId = `ms-${randomUUID().slice(0, 8)}`;
  const body = '旁白：第一句。\n林夏：第二句。\n周远：第三句。\n旁白：第四句。\n林夏：第五句。';
  transaction(db, () => {
    db.prepare(
      `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, body, created_at)
       VALUES (?, ?, 'script', '第 1 集', 'episode', ?, ?)`
    ).run(workId, msId, body, now);
    db.prepare(
      `INSERT INTO episodes(work_id, id, number, title, mode, updated_at, last_edited_at)
       VALUES (?, ?, 1, '第 1 集', 'script', ?, ?)`
    ).run(workId, episodeId, now, now);
    db.prepare(
      `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
       VALUES (?, ?, 1, ?, 0, ?, ?)`
    ).run(workId, episodeId, msId, body.length, now);
    db.prepare(
      `INSERT INTO scripts(work_id, episode_id, rev, source_rev, book_rev, mode, context_json, created_at)
       VALUES (?, ?, 1, 1, 0, 'script', '{"schemaVersion":1,"intro":"回归测试"}', ?)`
    ).run(workId, episodeId, now);
    db.prepare(
      `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
       VALUES (?, ?, 1, 's1', '近距离听众', '雨夜旧宅', '连续敲门与异响', '克制紧张')`
    ).run(workId, episodeId);

    const lineSpecs = [
      { id: 'L1', pos: 1, char: charIds[0], body: '第一句。', dir: '低缓沉稳起句', s: 3, e: 7 },
      { id: 'L2', pos: 2, char: charIds[1], body: '第二句。', dir: '紧促低声追问', s: 11, e: 15 },
      { id: 'L3', pos: 3, char: charIds[2] ?? charIds[1], body: '第三句。', dir: '迟疑停顿回答', s: 19, e: 23 },
      { id: 'L4', pos: 4, char: charIds[0], body: '第四句。', dir: '收尾留白放慢', s: 27, e: 31 },
      { id: 'L5', pos: 5, char: charIds[1], body: '第五句。', dir: '压低声线试探', s: 35, e: 39 },
    ];
    for (const l of lineSpecs) {
      db.prepare(
        `INSERT INTO lines(work_id, episode_id, script_rev, id, position, character_id, body, scene_id, direction)
         VALUES (?, ?, 1, ?, ?, ?, ?, 's1', ?)`
      ).run(workId, episodeId, l.id, l.pos, l.char, l.body, l.dir);
      db.prepare(
        `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset)
         VALUES (?, ?, 1, ?, 1, 'quote', ?, ?, ?)`
      ).run(workId, episodeId, l.id, msId, l.s, l.e);
    }

    db.prepare(
      `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, estimated_ms)
       VALUES (?, ?, 1, 'seg1', 'L1', 'L2', '前两句连录', 4000),
              (?, ?, 1, 'seg2', 'L3', 'L5', '后三句连录', 6000)`
    ).run(workId, episodeId, workId, episodeId);

    const manualFields = autoGenerate ? '["autoGenerate"]' : '[]';
    for (let i = 1; i <= cueCount; i++) {
      const startLine = i <= 2 ? 'L1' : i <= 5 ? 'L3' : i <= 8 ? 'L4' : 'L5';
      db.prepare(
        `INSERT INTO sound_cues(work_id, episode_id, script_rev, id, kind, label, start_line, anchor_kind, decision, manual_fields)
         VALUES (?, ?, 1, ?, 'sfx', ?, ?, 'end', 'pending', ?)`
      ).run(workId, episodeId, `cue${i}`, `独立拟音效果第${i}号`, startLine, manualFields);
    }

    db.prepare('UPDATE scripts SET published_at = ? WHERE work_id = ? AND episode_id = ? AND rev = 1').run(
      now,
      workId,
      episodeId
    );
    db.prepare('UPDATE episodes SET script_rev = 1, studio_opened_at = ? WHERE work_id = ? AND id = ?').run(
      now,
      workId,
      episodeId
    );
  });
};

it('R4 回归案例 1：男青年角色被错误配置为女声（冲突前置拦截、正确编入男青年基准、变更性别指纹失效）', async (t) => {
  const { db, settings } = await setupIsolated(t);
  const wav = makeWav(2);
  let capturedPrompt = '';
  let capturedBodyKeys = [];
  const transport = {
    async post(_cfg, _action, body) {
      capturedPrompt = body.input.voice_prompt;
      capturedBodyKeys = Object.keys(body.input);
      return {
        status: 200,
        body: {
          request_id: 'req-case1',
          output: { voice_id: 'qwen-case1-male', target_model: PLUS, preview_audio: { data: wav.toString('base64') } },
        },
      };
    },
    async download() {
      return wav;
    },
  };
  const speech = new SpeechService(db, settings, plainCodec, transport);
  t.after(() => speech.dispose());

  // 1) 男青年配女声描述必须前置冲突拦截，零云端请求
  const conflict = detectVoicePromptConflict('male', 'young', '清甜少女女声，嗓音纤细轻柔');
  assert.equal(conflict.hasConflict, true);
  assert.equal(conflict.kind, 'gender');
  await assert.rejects(
    speech.plan({
      kind: 'design',
      gender: 'male',
      age: 'young',
      prompt: '清甜少女女声，嗓音纤细轻柔',
      previewText: '破车机，回家这条路闭着眼都能开。',
    }),
    /女性声线|男性声线|冲突/
  );

  // 2) 合法男青年配置：voice_prompt 稳定带入「青年男声，」，且不发不存在的 gender/age 参数
  const compiled = compileVoiceDesignPrompt({ gender: 'male', age: 'young', prompt: '咬字干脆，尾音利落克制' });
  assert.match(compiled, /^青年男声，/);
  const maleInput = {
    kind: 'design',
    gender: 'male',
    age: 'young',
    prompt: '咬字干脆，尾音利落克制',
    previewText: '破车机，回家这条路闭着眼都能开。',
  };
  const planMale = await speech.plan(maleInput);
  const doneMale = await speech.confirm({ jobId: planMale.job.id, input: maleInput, approveCost: true });
  assert.equal(doneMale.state, 'ready');
  assert.equal(capturedPrompt, '青年男声，咬字干脆，尾音利落克制');
  assert.equal(capturedBodyKeys.includes('gender'), false);
  assert.equal(capturedBodyKeys.includes('age'), false);

  // 3) 改为女声后必须生成全新任务，绝不复用男声候选
  const planFemale = await speech.plan({
    kind: 'design',
    gender: 'female',
    age: 'young',
    prompt: '咬字干脆，尾音利落克制',
    previewText: '破车机，回家这条路闭着眼都能开。',
  });
  assert.notEqual(planFemale.job.id, planMale.job.id);
});

it('R4 回归案例 2：导航电子女声与男主连续对话参考音映射精确按 characterId 隔离（不受听者称呼与同名干扰）', () => {
  const narration = compileNextSegmentPrompt({
    roleSlots: [{ characterId: 'narrator', characterName: '旁白', slot: 1 }],
    lines: ['街上还是老样子。', '那扇门却开了。', '他停下脚步。'].map((body, i) => ({
      body,
      characterId: 'narrator',
      characterName: '旁白',
      direction: i === 2 ? '在这里稍停' : '压低声线',
    })),
  });
  assert.equal(narration.match(/压低声线/g)?.length, 1);
  assert.match(narration, /顺着上句接着讲/);
  assert.match(narration, /在这里稍停/);
  assert.equal(narration.match(/@voice1/g)?.length, 3);
  // 场景 A：旁白(1) -> 导航电子女声(2) -> 宋怀昭(3，指导中提及导航电子女声) -> 旁白(1)
  const prompt = compileNextSegmentPrompt({
    sceneContext: '暴雨郊区公路车内',
    sceneDirection: '人声贴近，突出机械播报与真人反差',
    carryIn: null,
    sceneSound: null,
    roleSlots: [
      { characterId: 'narrator', characterName: '旁白', slot: 1 },
      { characterId: 'char-nav', characterName: '导航电子女声', slot: 2 },
      { characterId: 'char-song', characterName: '宋怀昭', slot: 3 },
    ],
    lines: [
      { characterId: 'narrator', characterName: '旁白', direction: '沉稳起句', body: '仪表盘泛着冷光。' },
      { characterId: 'char-nav', characterName: '导航电子女声', direction: '机械平直', body: '前方三百米右转。' },
      {
        characterId: 'char-song',
        characterName: '宋怀昭',
        direction: '说给导航电子女声听，接住导航电子女声的话，轻嗤吐槽',
        body: '破车机，回家这条路闭着眼都能开。',
      },
      {
        characterId: 'narrator',
        characterName: '旁白',
        direction: '轻快收束，重读顺手',
        body: '他顺手把导航点成静音。',
      },
    ],
  });
  assert.deepEqual(prompt.match(/@voice\d+/g), ['@voice1', '@voice2', '@voice3', '@voice1']);
  assert.match(prompt, /@voice3 说：“破车机，回家这条路闭着眼都能开。”/);

  // 场景 B：两个不同 characterId 的同名角色（如两个“门卫”绑定不同参考槽位），按 characterId 严格区分绝不串槽
  const sameNamePrompt = compileNextSegmentPrompt({
    sceneContext: '城门盘查',
    sceneDirection: '快节奏交锋',
    carryIn: null,
    sceneSound: null,
    roleSlots: [
      { characterId: 'guard-a', characterName: '门卫', slot: 1 },
      { characterId: 'guard-b', characterName: '门卫', slot: 2 },
    ],
    lines: [
      { characterId: 'guard-a', characterName: '门卫', direction: '粗声喝问', body: '站住，拿腰牌来。' },
      { characterId: 'guard-b', characterName: '门卫', direction: '尖细补充', body: '把车帘也掀开看看。' },
    ],
  });
  assert.deepEqual(sameNamePrompt.match(/@voice\d+/g), ['@voice1', '@voice2']);
});

it('R4 回归案例 3：单段超过引擎允许的参考音数量（>3 种参考音色）提前检出切点并 100% 拦截零合成', async (t) => {
  const { root, db, settings, workspaceId } = await setupIsolated(t);
  const wav = makeWav(2);
  const v1 = await seedVoice(db, root, { workspaceId, name: '音色1', gender: 'male', ageBand: 'middle', wav });
  const v2 = await seedVoice(db, root, { workspaceId, name: '音色2', gender: 'female', ageBand: 'young', wav });
  const v3 = await seedVoice(db, root, { workspaceId, name: '音色3', gender: 'male', ageBand: 'young', wav });
  const v4 = await seedVoice(db, root, { workspaceId, name: '音色4', gender: 'female', ageBand: 'elder', wav });

  // 1) 规划期边界检查直接检出并给出自然切点建议
  const check = planBoundaries(
    [
      { id: 'L1', position: 1, characterId: 'c1', body: '句一', triggers: [] },
      { id: 'L2', position: 2, characterId: 'c2', body: '句二', triggers: [] },
      { id: 'L3', position: 3, characterId: 'c3', body: '句三', triggers: [] },
      { id: 'L4', position: 4, characterId: 'c4', body: '句四', triggers: [] },
    ],
    new Map([
      ['c1', v1],
      ['c2', v2],
      ['c3', v3],
      ['c4', v4],
    ])
  );
  assert.ok(check.cuts.length >= 1);
  assert.match(check.reason, /4 种音色/);

  // 2) 实际试制与统一制作预检 100% 拦截，0 云端请求
  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '四音色超限测试' });
  const d1 = await works.saveCharacter({ workId: work.id, name: '角色乙', roleType: 'lead' });
  const c2 = d1.characters.find((c) => c.name === '角色乙').id;
  const d2 = await works.saveCharacter({ workId: work.id, name: '角色丙', roleType: 'supporting' });
  const c3 = d2.characters.find((c) => c.name === '角色丙').id;
  const d3 = await works.saveCharacter({ workId: work.id, name: '角色丁', roleType: 'supporting' });
  const c4 = d3.characters.find((c) => c.name === '角色丁').id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: v1 });
  await works.bindCharacterVoice({ workId: work.id, characterId: c2, voiceId: v2 });
  await works.bindCharacterVoice({ workId: work.id, characterId: c3, voiceId: v3 });
  await works.bindCharacterVoice({ workId: work.id, characterId: c4, voiceId: v4 });

  const epId = 'ep-overflow';
  const now = Date.now();
  const body = '旁白：一。\n角色乙：二。\n角色丙：三。\n角色丁：四。';
  transaction(db, () => {
    db.prepare(
      `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, body, created_at) VALUES (?, 'ms1', 'script', '一', 'episode', ?, ?)`
    ).run(work.id, body, now);
    db.prepare(
      `INSERT INTO episodes(work_id, id, number, title, mode, updated_at, last_edited_at) VALUES (?, ?, 1, '一', 'script', ?, ?)`
    ).run(work.id, epId, now, now);
    db.prepare(
      `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at) VALUES (?, ?, 1, 'ms1', 0, ?, ?)`
    ).run(work.id, epId, body.length, now);
    db.prepare(
      `INSERT INTO scripts(work_id, episode_id, rev, source_rev, book_rev, mode, context_json, created_at) VALUES (?, ?, 1, 1, 0, 'script', '{"schemaVersion":1}', ?)`
    ).run(work.id, epId, now);
    db.prepare(`INSERT INTO scenes(work_id, episode_id, script_rev, id, direction) VALUES (?, ?, 1, 's1', '紧迫')`).run(
      work.id,
      epId
    );
    const entries = [
      ['L1', 1, 'narrator', '一。'],
      ['L2', 2, c2, '二。'],
      ['L3', 3, c3, '三。'],
      ['L4', 4, c4, '四。'],
    ];
    for (const [id, pos, cid, text] of entries) {
      db.prepare(
        `INSERT INTO lines(work_id, episode_id, script_rev, id, position, character_id, body, scene_id, direction) VALUES (?, ?, 1, ?, ?, ?, ?, 's1', '紧凑对白')`
      ).run(work.id, epId, id, pos, cid, text);
      db.prepare(
        `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset) VALUES (?, ?, 1, ?, 1, 'quote', 'ms1', 0, 2)`
      ).run(work.id, epId, id);
    }
    db.prepare(
      `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, estimated_ms) VALUES (?, ?, 1, 'seg1', 'L1', 'L4', '四人同段', 6000)`
    ).run(work.id, epId);
    db.prepare('UPDATE scripts SET published_at = ? WHERE work_id = ? AND episode_id = ? AND rev = 1').run(
      now,
      work.id,
      epId
    );
    db.prepare('UPDATE episodes SET script_rev = 1 WHERE work_id = ? AND id = ?').run(work.id, epId);
  });

  let synthPosts = 0;
  const mockTransport = {
    async post() {
      synthPosts += 1;
      throw new Error('不应发起任何合成请求');
    },
    async download() {
      return wav;
    },
  };
  const episodes = createEpisodesService(db, settings, { codec: plainCodec, speechTransport: mockTransport });

  const trialRes = await episodes.planProductionJob({
    workId: work.id,
    episodeId: epId,
    baseScriptRev: 1,
    scope: 'trial',
    segmentId: 'seg1',
  });
  assert.equal(trialRes.ok, false);
  assert.equal(trialRes.code, 'LIMIT');

  const epRes = await episodes.planProductionJob({
    workId: work.id,
    episodeId: epId,
    baseScriptRev: 1,
    scope: 'episode',
  });
  assert.equal(epRes.ok, false);
  assert.equal(epRes.code, 'LIMIT');
  assert.equal(synthPosts, 0);
});

it('R4 回归案例 4 & 5：十处独立音效全部选 AI 生成（确认前 0 请求），试制 2 处、移除 1 处后整集仅新增 7 处，重混 0 请求', async (t) => {
  const { root, db, settings, workspaceId } = await setupIsolated(t);
  const wav = makeWav(1.5);
  const v1 = await seedVoice(db, root, { workspaceId, name: '旁白声', gender: 'male', ageBand: 'middle', wav });
  const v2 = await seedVoice(db, root, { workspaceId, name: '林夏声', gender: 'female', ageBand: 'young', wav });
  const v3 = await seedVoice(db, root, { workspaceId, name: '周远声', gender: 'male', ageBand: 'young', wav });

  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '十音效回归剧' });
  const linId = (await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' })).characters.find(
    (c) => c.name === '林夏'
  ).id;
  const zhouId = (await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'lead' })).characters.find(
    (c) => c.name === '周远'
  ).id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: v1 });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: v2 });
  await works.bindCharacterVoice({ workId: work.id, characterId: zhouId, voiceId: v3 });

  const episodeId = 'ep-ten-cues';
  seedTenCueEpisode(db, {
    workId: work.id,
    episodeId,
    charIds: ['narrator', linId, zhouId],
    cueCount: 10,
    autoGenerate: false,
  });

  let sfxPosts = 0;
  let vocalPosts = 0;
  const transport = {
    async post(_cfg, action, body) {
      if (action === 'SpeechSynthesizer' && !Array.isArray(body.input?.references)) {
        sfxPosts += 1;
        return {
          status: 200,
          body: {
            request_id: `req-sfx-${sfxPosts}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-${sfxPosts}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 4 },
          },
        };
      }
      vocalPosts += 1;
      return {
        status: 200,
        body: {
          request_id: `req-vocal-${vocalPosts}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/vocal-${vocalPosts}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 2 },
        },
      };
    },
    async download() {
      return wav;
    },
  };
  const speech = new SpeechService(db, settings, plainCodec, transport);
  t.after(() => speech.dispose());
  const episodes = createEpisodesService(db, settings, { codec: plainCodec, speechTransport: transport, speech });

  // 案例 4：十处独立音效全部选 AI 生成，确认前 0 请求
  const initDetail = await episodes.get(work.id, episodeId);
  const allCueIds = initDetail.soundCues.map((c) => c.id);
  assert.equal(allCueIds.length, 10);
  await episodes.skipPendingCues({
    workId: work.id,
    episodeId,
    baseScriptRev: initDetail.episode.scriptRev,
    generateCueIds: allCueIds,
  });
  const markedDetail = await episodes.get(work.id, episodeId);
  assert.equal(sfxPosts, 0);
  assert.equal(vocalPosts, 0);

  await episodes.reviewSpeakers({
    workId: work.id,
    episodeId,
    baseScriptRev: markedDetail.episode.scriptRev,
    action: 'confirm',
  });
  const fullPreview = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: markedDetail.episode.scriptRev,
    scope: 'episode',
  });
  assert.equal(fullPreview.ok, true);
  assert.equal(fullPreview.effects.newRequestCount, 10);
  assert.equal(sfxPosts, 0);
  episodes.cancelProductionJob({ workId: work.id, episodeId, jobId: fullPreview.jobId });

  // 案例 5：试制 seg1（包含 cue1、cue2）-> 仅新增 2 条音效 + 1 条人声
  const trialPlan = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: markedDetail.episode.scriptRev,
    scope: 'trial',
    segmentId: 'seg1',
  });
  assert.equal(trialPlan.ok, true);
  assert.equal(trialPlan.effects.newRequestCount, 2);
  const trialStart = await episodes.confirmProductionJob({
    workId: work.id,
    episodeId,
    jobId: trialPlan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(trialStart.ok, true, JSON.stringify(trialStart));
  const trialDone = await waitForSettled(episodes, trialPlan.jobId);
  assert.equal(trialDone.state, 'succeeded', JSON.stringify(trialDone));
  assert.equal(sfxPosts, 2);
  assert.equal(vocalPosts, 1);

  // 移除 cue3 -> 剩余待生成 7 处
  const afterTrial = await episodes.get(work.id, episodeId);
  await episodes.removeSoundCue({
    workId: work.id,
    episodeId,
    baseScriptRev: afterTrial.episode.scriptRev,
    cueId: 'cue3',
  });
  const afterRemove = await episodes.get(work.id, episodeId);
  const epPlan = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: afterRemove.episode.scriptRev,
    scope: 'episode',
  });
  assert.equal(epPlan.ok, true);
  assert.equal(epPlan.effects.newRequestCount, 7);
  const epStart = await episodes.confirmProductionJob({
    workId: work.id,
    episodeId,
    jobId: epPlan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(epStart.ok, true, JSON.stringify(epStart));
  const epDone = await waitForSettled(episodes, epPlan.jobId);
  assert.equal(epDone.state, 'succeeded', JSON.stringify(epDone));
  assert.equal(sfxPosts, 9);
  assert.equal(vocalPosts, 2);

  // 无改动再次规划整集 -> remix_only，新音效 0，新人声 0
  const afterEp = await episodes.get(work.id, episodeId);
  const remixPlan = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: afterEp.episode.scriptRev,
    scope: 'episode',
  });
  assert.equal(remixPlan.ok, true);
  assert.equal(remixPlan.mode, 'remix_only');
  assert.equal(remixPlan.effects.newRequestCount, 0);
  const remixStart = await episodes.confirmProductionJob({
    workId: work.id,
    episodeId,
    jobId: remixPlan.jobId,
    approveCost: false,
    consentToUpload: false,
  });
  assert.equal(remixStart.ok, true);
  const remixDone = await waitForSettled(episodes, remixPlan.jobId);
  assert.equal(remixDone.state, 'succeeded');
  assert.equal(sfxPosts, 9);
  assert.equal(vocalPosts, 2);
});

it('R4 回归案例 6 & 7：已有回执但下载失败仅续传(POST +0)；结果未知禁止自动重发，仅核对风险确认后 retryJobId 补发一次', async (t) => {
  const { db, settings } = await setupIsolated(t);
  const wav = makeWav(2);
  let postCount = 0;
  let downloadCount = 0;
  let failDownloadOnce = true;
  let hangTimeoutOnce = false;

  const transport = {
    async post(_cfg, action) {
      postCount += 1;
      if (hangTimeoutOnce) {
        hangTimeoutOnce = false;
        const err = new Error('Headers Timeout Error');
        err.code = 'UND_ERR_HEADERS_TIMEOUT';
        throw err;
      }
      if (action === 'SpeechSynthesizer') {
        return {
          status: 200,
          body: {
            request_id: `req-sfx-${postCount}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/resume.wav',
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 4 },
          },
        };
      }
      return {
        status: 200,
        body: {
          request_id: `req-design-${postCount}`,
          output: {
            voice_id: `qwen-r4-${postCount}`,
            target_model: PLUS,
            preview_audio: { data: wav.toString('base64') },
          },
        },
      };
    },
    async download() {
      downloadCount += 1;
      if (failDownloadOnce) {
        failDownloadOnce = false;
        throw new Error('ECONNRESET during download');
      }
      return wav;
    },
  };

  const speech = new SpeechService(db, settings, plainCodec, transport);
  t.after(() => speech.dispose());

  // 案例 6：已有回执但下载失败 -> recover 仅触发 GET 下载，POST 增量为 0
  const sfxInput = { kind: 'sfx', prompt: '铁门缓慢推开吱呀声', seconds: 4 };
  const sfxPlan = await speech.plan(sfxInput);
  const sfxFirst = await speech.confirm({ jobId: sfxPlan.job.id, input: sfxInput, approveCost: true });
  assert.equal(sfxFirst.state, 'received');
  assert.equal(postCount, 1);
  assert.equal(downloadCount, 1);

  const sfxRecovered = await speech.recover(sfxPlan.job.id);
  assert.equal(sfxRecovered.state, 'ready');
  assert.equal(postCount, 1);
  assert.equal(downloadCount, 2);

  // 案例 7：发包后超时落入 unknown -> 普通 plan 不重发，仅显式 retryJobId 允许新建 1 次且保留原 unknown 记录
  hangTimeoutOnce = true;
  const designInput = {
    kind: 'design',
    gender: 'male',
    age: 'middle',
    prompt: '深沉厚重的讲述声线，尾音稳健',
    previewText: '旧钟停下的时候，窗外的雨声也跟着停了。',
  };
  const d1 = await speech.plan(designInput);
  const d1Unknown = await speech.confirm({ jobId: d1.job.id, input: designInput, approveCost: true });
  assert.equal(d1Unknown.state, 'unknown');
  assert.equal(postCount, 2);

  // 普通再次规划返回原 unknown，绝不自动重发
  const blocked = await speech.plan(designInput);
  assert.equal(blocked.job.id, d1.job.id);
  assert.equal(blocked.job.state, 'unknown');
  assert.equal(postCount, 2);

  // 用户明确核对账单接受风险后显式 retryJobId（confirm 也必须显式携带 retryJobId 防止绕过确认）
  const d2 = await speech.plan(designInput, { retryJobId: d1.job.id });
  assert.notEqual(d2.job.id, d1.job.id);
  await assert.rejects(
    speech.confirm({ jobId: d2.job.id, input: designInput, approveCost: true }),
    /核对上一次生成任务/
  );
  const d2Done = await speech.confirm({
    jobId: d2.job.id,
    input: designInput,
    approveCost: true,
    retryJobId: d1.job.id,
  });
  assert.equal(d2Done.state, 'ready');
  assert.equal(postCount, 3);
  assert.equal(db.prepare('SELECT state FROM generation_jobs WHERE id = ?').get(d1.job.id).state, 'unknown');
});

it('R4 回归案例 8：切换页面（退订监听）后后台制作任务继续推进，返回页面通过 jobId / seq 完整重连至完成', async (t) => {
  const { root, db, settings, workspaceId } = await setupIsolated(t);
  const wav = makeWav(1.5);
  const v1 = await seedVoice(db, root, { workspaceId, name: '旁白声', gender: 'male', ageBand: 'middle', wav });
  const v2 = await seedVoice(db, root, { workspaceId, name: '林夏声', gender: 'female', ageBand: 'young', wav });

  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '切页重连剧' });
  const linId = (await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' })).characters.find(
    (c) => c.name === '林夏'
  ).id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: v1 });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: v2 });

  const episodeId = 'ep-reconnect';
  seedTenCueEpisode(db, { workId: work.id, episodeId, charIds: ['narrator', linId], cueCount: 1, autoGenerate: true });

  let releaseFirstVocal;
  const firstVocalStarted = new Promise((r) => {
    releaseFirstVocal = r;
  });
  let continueVocal;
  const vocalGate = new Promise((r) => {
    continueVocal = r;
  });
  let postIdx = 0;

  const transport = {
    async post(_cfg, action, body) {
      postIdx += 1;
      if (action === 'SpeechSynthesizer' && Array.isArray(body.input?.references) && postIdx === 2) {
        releaseFirstVocal();
        await vocalGate;
      }
      return {
        status: 200,
        body: {
          request_id: `req-rc-${postIdx}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/rc-${postIdx}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 2 },
        },
      };
    },
    async download() {
      return wav;
    },
  };
  const speech = new SpeechService(db, settings, plainCodec, transport);
  t.after(() => speech.dispose());
  const episodes = createEpisodesService(db, settings, { codec: plainCodec, speechTransport: transport, speech });

  await episodes.reviewSpeakers({ workId: work.id, episodeId, baseScriptRev: 1, action: 'confirm' });
  const plan = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
    scope: 'episode',
  });
  assert.equal(plan.ok, true);

  // 页面第一次挂载订阅
  const seqBeforeLeave = [];
  const unsub1 = episodes.subscribeProductionJobEvents((ev) => {
    if (ev.snapshot.jobId === plan.jobId) seqBeforeLeave.push(ev.snapshot.seq);
  });

  const started = await episodes.confirmProductionJob({
    workId: work.id,
    episodeId,
    jobId: plan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(started.ok, true);

  // 等待进入配音阶段 -> 模拟页面离开卸载（仅退订监听，不中止任务）
  await firstVocalStarted;
  unsub1();
  const activeMid = episodes.getActiveProductionJob(work.id, episodeId);
  assert.ok(activeMid && activeMid.jobId === plan.jobId);
  assert.equal(activeMid.state, 'running_speech');

  // 模拟用户重新回到导演台重新订阅并放行后台任务完成
  const seqAfterReturn = [];
  const unsub2 = episodes.subscribeProductionJobEvents((ev) => {
    if (ev.snapshot.jobId === plan.jobId) seqAfterReturn.push(ev.snapshot.seq);
  });
  const settledPromise = waitForSettled(episodes, plan.jobId);
  continueVocal();
  const settled = await settledPromise;
  unsub2();

  assert.equal(settled.state, 'succeeded', JSON.stringify(settled));
  assert.ok(seqBeforeLeave.length > 0 && seqAfterReturn.length > 0);
  assert.ok(seqAfterReturn.at(-1) > seqBeforeLeave.at(-1));
});

it('R4 回归案例 9：应用重启后恢复持久化状态（sending->unknown、run->paused，已完成音效与录音 100% 保留可复用）', async (t) => {
  const { dir, root, db, settings, workspaceId } = await setupIsolated(t);
  const wav = makeWav(1.5);
  const v1 = await seedVoice(db, root, { workspaceId, name: '旁白声', gender: 'male', ageBand: 'middle', wav });
  const v2 = await seedVoice(db, root, { workspaceId, name: '林夏声', gender: 'female', ageBand: 'young', wav });

  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '重启恢复剧' });
  const linId = (await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' })).characters.find(
    (c) => c.name === '林夏'
  ).id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: v1 });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: v2 });

  const episodeId = 'ep-restart';
  seedTenCueEpisode(db, { workId: work.id, episodeId, charIds: ['narrator', linId], cueCount: 2, autoGenerate: true });

  // 模拟：已有一条完成的音效入库，一条录音已就绪，另有一条处于 sending 的任务与一个 running_speech 的制作 run
  const now = Date.now();
  const sfxAssetId = await storeAudio(db, root, 'sfx/done', wav, 'wav');
  const runId = randomUUID();
  const readySfxJobId = randomUUID();
  const sendingJobId = randomUUID();
  transaction(db, () => {
    db.prepare(
      `INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, expires_at, created_at, estimated_micros)
       VALUES (?, 'sfx', ?, 'qwen-audio-next', ?, '{"schemaVersion":1}', ?, ?, 0)`
    ).run(readySfxJobId, workspaceId, `h-${readySfxJobId}`, now + 600_000, now);
    db.prepare("UPDATE generation_jobs SET approved_at = ?, state = 'sending' WHERE id = ?").run(now, readySfxJobId);
    db.prepare("UPDATE generation_jobs SET state = 'received', provider_request_id = 'req-done-sfx' WHERE id = ?").run(
      readySfxJobId
    );
    db.prepare("UPDATE generation_jobs SET state = 'ready', result_asset_id = ?, receipt_json = '{}' WHERE id = ?").run(
      sfxAssetId,
      readySfxJobId
    );

    db.prepare(
      `INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, expires_at, created_at, estimated_micros)
       VALUES (?, 'sfx', ?, 'qwen-audio-next', ?, '{"schemaVersion":1}', ?, ?, 0)`
    ).run(sendingJobId, workspaceId, `h-${sendingJobId}`, now + 600_000, now);
    db.prepare("UPDATE generation_jobs SET approved_at = ?, state = 'sending' WHERE id = ?").run(now, sendingJobId);

    db.prepare(
      `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, job_id, added_at)
       VALUES ('lib-sfx-done', 'sfx', 'qwen', '独立拟音效果第1号', '音效', '[]', 0, 1500, 'sfx-1.wav', 'WAV', '72 KB', ?, ?, ?)`
    ).run(sfxAssetId, readySfxJobId, now);

    db.prepare(
      `INSERT INTO production_runs(id, work_id, episode_id, scope, mode, workspace_id, base_script_rev, current_script_rev, approved_scope_hash, manifest_json, state, approved_at, consent_at, expires_at, created_at, updated_at)
       VALUES (?, ?, ?, 'episode', 'record_and_mix', ?, 1, 1, 'hash-ok', '{"schemaVersion":1}', 'running_speech', ?, ?, ?, ?, ?)`
    ).run(runId, work.id, episodeId, workspaceId, now, now, now + 600_000, now, now);
    db.prepare(
      `INSERT INTO production_run_effects(run_id, ordinal, prompt_key, cue_ids_json, prompt, seconds, generation_job_id, library_item_id, state, updated_at)
       VALUES (?, 1, 'k1', '["cue1"]', '独立拟音效果第1号', 4, ?, 'lib-sfx-done', 'attached', ?),
              (?, 2, 'k2', '["cue2"]', '独立拟音效果第2号', 4, ?, NULL, 'sending', ?)`
    ).run(runId, readySfxJobId, now, runId, sendingJobId, now);
  });

  // 模拟进程重启：关闭数据库后重新 initializeDatabase（内部自动调用 recoverInterruptedTasks）
  closeDatabase();
  initializeDatabase(dir);
  const db2 = getDatabase();

  assert.equal(db2.prepare('SELECT state FROM generation_jobs WHERE id = ?').get(sendingJobId).state, 'unknown');
  const runAfter = db2.prepare('SELECT state, reason_code FROM production_runs WHERE id = ?').get(runId);
  assert.equal(runAfter.state, 'paused');
  assert.equal(runAfter.reason_code, 'PROCESS_EXIT');

  const effectsAfter = db2
    .prepare('SELECT ordinal, state, library_item_id FROM production_run_effects WHERE run_id = ? ORDER BY ordinal')
    .all(runId);
  assert.equal(effectsAfter[0].state, 'attached');
  assert.equal(effectsAfter[0].library_item_id, 'lib-sfx-done');
  assert.equal(effectsAfter[1].state, 'unknown');
  // 已入库音效完整保留
  assert.ok(db2.prepare("SELECT id FROM library_items WHERE id = 'lib-sfx-done'").get());
  void settings;
});

it('R4 回归案例 10：制作期间修改角色绑定导致已确认范围变化 -> verifying_scope 拦截为 scope_changed，人声 0 计费且保留已完成音效', async (t) => {
  const { root, db, settings, workspaceId } = await setupIsolated(t);
  const wav = makeWav(1.5);
  const v1 = await seedVoice(db, root, { workspaceId, name: '旁白声', gender: 'male', ageBand: 'middle', wav });
  const v2 = await seedVoice(db, root, { workspaceId, name: '林夏原声', gender: 'female', ageBand: 'young', wav });
  const v2Alt = await seedVoice(db, root, { workspaceId, name: '林夏新声', gender: 'female', ageBand: 'middle', wav });

  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '范围变更剧' });
  const linId = (await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' })).characters.find(
    (c) => c.name === '林夏'
  ).id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: v1 });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: v2 });

  const episodeId = 'ep-scope-change';
  seedTenCueEpisode(db, { workId: work.id, episodeId, charIds: ['narrator', linId], cueCount: 1, autoGenerate: true });

  let sfxPosts = 0;
  let vocalPosts = 0;
  const transport = {
    async post(_cfg, action, body) {
      if (action === 'SpeechSynthesizer' && !Array.isArray(body.input?.references)) {
        sfxPosts += 1;
        // 就在音效生成期间，修改林夏的音色绑定！
        await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: v2Alt });
        return {
          status: 200,
          body: {
            request_id: `req-sfx-${sfxPosts}`,
            output: {
              finish_reason: 'stop',
              audio: {
                url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-scope.wav',
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
            },
            usage: { duration: 4 },
          },
        };
      }
      vocalPosts += 1;
      throw new Error('范围变化后严禁发起人声合成请求');
    },
    async download() {
      return wav;
    },
  };
  const speech = new SpeechService(db, settings, plainCodec, transport);
  t.after(() => speech.dispose());
  const episodes = createEpisodesService(db, settings, { codec: plainCodec, speechTransport: transport, speech });

  await episodes.reviewSpeakers({ workId: work.id, episodeId, baseScriptRev: 1, action: 'confirm' });
  const plan = await episodes.planProductionJob({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
    scope: 'episode',
  });
  assert.equal(plan.ok, true);

  const started = await episodes.confirmProductionJob({
    workId: work.id,
    episodeId,
    jobId: plan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(started.ok, true, JSON.stringify(started));
  const outcome = await waitForSettled(episodes, plan.jobId);
  assert.equal(outcome.state, 'scope_changed', JSON.stringify(outcome));
  assert.equal(sfxPosts, 1);
  assert.equal(vocalPosts, 0);

  // 已完成的音效已成功入库并挂接到剧本，绝不丢失
  const detailAfter = await episodes.get(work.id, episodeId);
  assert.equal(detailAfter.soundCues[0].decision, 'matched');
  assert.ok(detailAfter.soundCues[0].libraryItemId);
});
