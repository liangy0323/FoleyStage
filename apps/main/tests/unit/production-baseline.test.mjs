import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const {
  initializeDatabase,
  getDatabase,
  closeDatabase,
  transaction,
} = require('../../dist/infrastructure/database/index.js');
const { createWorksService } = require('../../dist/modules/works/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { compileNextSegmentPrompt } = require('../../dist/modules/production/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
const { PLUS } = require('../../dist/modules/voices/qwen.js');

const plainCodec = {
  encrypt: async (value) => Buffer.from(value, 'utf8'),
  decrypt: async (value) => Buffer.from(value).toString('utf8'),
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

const setupIsolatedDb = (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-r1-baseline-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  initializeDatabase(dir);
  const db = getDatabase();
  const root = path.join(dir, 'workroot');
  db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);
  return { dir, root, db };
};

const registerVoiceInDb = async (db, root, { workspaceId, name, gender, ageBand, wav }) => {
  const jobId = randomUUID();
  const voiceId = randomUUID();
  const now = Date.now();
  const assetId = await storeAudio(db, root, `voices/${jobId}`, wav, 'wav');
  transaction(db, () => {
    db.prepare(
      `INSERT INTO generation_jobs(id, kind, workspace_id, model, input_hash, manifest_json, expires_at, created_at, estimated_micros)
       VALUES (?, 'design', ?, ?, ?, '{"schemaVersion":1}', ?, ?, 0)`
    ).run(jobId, workspaceId, PLUS, `hash-${jobId}`, now + 600_000, now);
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
       VALUES (?, 'designed', ?, ?, ?, ?, '1', ?, ?, '', ?, ?, '自然沉稳声线', '这是一段超过十五字的测试用标准试镜台词。', ?)`
    ).run(voiceId, name, workspaceId, PLUS, `remote-${jobId}`, gender, ageBand, assetId, now, jobId);
    db.prepare(
      `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
       VALUES (?, ?, ?, 2000, ?, 'audio/wav', 'design', ?)`
    ).run(`ref-${voiceId}`, voiceId, assetId, wav.length, `generation_jobs/${jobId}`);
  });
  return { voiceId, assetId };
};

const seedPublishedEpisode = (db, { workId, episodeId, linId, zhouId, withAutoGenCue = false }) => {
  const now = Date.now();
  const msId = `ms-${randomUUID().slice(0, 8)}`;
  const body =
    '旁白：门外响了两下。\n林夏：你不是说他今晚不回来吗？\n周远：我……我说的是明晚。\n旁白：屋里瞬间安静下来。';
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
       VALUES (?, ?, 1, 1, 0, 'script', '{"schemaVersion":1,"intro":"基线剧本"}', ?)`
    ).run(workId, episodeId, now);
    db.prepare(
      `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
       VALUES (?, ?, 1, 's1', '近距离听众', '午夜旧宅', '敲门打断对话', '压低克制')`
    ).run(workId, episodeId);

    const lines = [
      { id: 'L1', pos: 1, char: 'narrator', body: '门外响了两下。', dir: '低缓沉稳起句', s: 3, e: 10 },
      { id: 'L2', pos: 2, char: linId, body: '你不是说他今晚不回来吗？', dir: '紧促低声追问', s: 14, e: 26 },
      { id: 'L3', pos: 3, char: zhouId, body: '我……我说的是明晚。', dir: '迟疑半拍压低辩解', s: 30, e: 39 },
      { id: 'L4', pos: 4, char: 'narrator', body: '屋里瞬间安静下来。', dir: '收尾留白放慢', s: 43, e: 52 },
    ];
    for (const l of lines) {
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
       VALUES (?, ?, 1, 'seg1', 'L1', 'L1', '开篇旁白', 3000),
              (?, ?, 1, 'seg2', 'L2', 'L4', '双人追问与收尾', 9000)`
    ).run(workId, episodeId, workId, episodeId);

    if (withAutoGenCue) {
      db.prepare(
        `INSERT INTO sound_cues(work_id, episode_id, script_rev, id, kind, label, start_line, anchor_kind, decision, manual_fields)
         VALUES (?, ?, 1, 'cue1', 'sfx', '木门轻敲两下', 'L1', 'end', 'pending', '["autoGenerate"]'),
                (?, ?, 1, 'cue2', 'sfx', '木门轻敲两下', 'L2', 'start', 'pending', '["autoGenerate"]')`
      ).run(workId, episodeId, workId, episodeId);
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

it('R1 基线锁定：数据库 v1 关键表/触发器完整，试制与整集规划、复用与参考槽输出确定一致', async (t) => {
  const { root, db } = setupIsolatedDb(t);

  // 1. 锁定数据库 v3 标识、版本号与核心对象集合
  assert.equal(db.prepare('PRAGMA application_id').get().application_id, 0x464f4c59);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
  const tableNames = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((r) => String(r.name))
  );
  for (const required of [
    'assets',
    'billing_records',
    'generation_jobs',
    'library_items',
    'voices',
    'voice_cloud_deletions',
    'voice_refs',
    'works',
    'characters',
    'character_voice_advice',
    'acting_memory',
    'manuscripts',
    'episodes',
    'scripts',
    'lines',
    'segments',
    'sound_cues',
    'quotes',
    'requests',
    'recordings',
    'mixes',
    'exports',
    'ai_runs',
    'ai_steps',
    'production_runs',
    'production_run_effects',
    'job_cloud_deletions',
  ]) {
    assert.equal(tableNames.has(required), true, `基线数据库缺少表：${required}`);
  }

  // 2. 配置隔离百炼工作区并注册 3 条可用参考音色
  const settings = new SettingsService(db, plainCodec);
  const workspaceId = 'ws-r1-baseline';
  await settings.apply({
    type: 'saveSpeech',
    draft: {
      workspaceId,
      apiKey: 'sk-r1-baseline-key',
      proxyMode: 'direct',
      customProxyUrl: '',
    },
  });
  const wav = makeWav(2);
  const vNarrator = await registerVoiceInDb(db, root, {
    workspaceId,
    name: '旁白男声',
    gender: 'male',
    ageBand: 'middle',
    wav,
  });
  const vLin = await registerVoiceInDb(db, root, {
    workspaceId,
    name: '林夏女声',
    gender: 'female',
    ageBand: 'young',
    wav,
  });
  const vZhou = await registerVoiceInDb(db, root, {
    workspaceId,
    name: '周远男声',
    gender: 'male',
    ageBand: 'young',
    wav,
  });

  // 3. 创建作品、角色绑定及已发布单集
  const works = createWorksService(db);
  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟-R1基线' });
  const detail1 = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const linId = detail1.characters.find((c) => c.name === '林夏').id;
  const detail2 = await works.saveCharacter({ workId: work.id, name: '周远', roleType: 'lead' });
  const zhouId = detail2.characters.find((c) => c.name === '周远').id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: vNarrator.voiceId });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: vLin.voiceId });
  await works.bindCharacterVoice({ workId: work.id, characterId: zhouId, voiceId: vZhou.voiceId });

  const episodeId = `ep-${randomUUID().slice(0, 8)}`;
  seedPublishedEpisode(db, { workId: work.id, episodeId, linId, zhouId, withAutoGenCue: false });

  // 4. 锁定单段试制与整集制作的规划范围、槽位顺序及复用规则
  let postCalls = 0;
  const mockTransport = {
    async post() {
      postCalls += 1;
      return {
        status: 200,
        body: {
          request_id: `req-synth-${postCalls}`,
          output: {
            finish_reason: 'stop',
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/mock.wav',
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

  const episodes = createEpisodesService(db, settings, {
    codec: plainCodec,
    speechTransport: mockTransport,
    launchWorker: () => {
      throw new Error('基线测试不调用 LLM Worker');
    },
  });

  // 4a. 单段规划（seg2：3 个角色按出场顺序占槽 1=林夏, 2=周远, 3=旁白）
  await episodes.reviewSpeakers({ workId: work.id, episodeId, baseScriptRev: 1, action: 'confirm' });
  const trialPlan = await episodes.planSegmentTrial({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
    segmentId: 'seg2',
    forceRerecord: false,
  });
  assert.equal(trialPlan.ok, true);
  assert.equal(trialPlan.reused, false);
  assert.equal(trialPlan.references.length, 3);
  assert.deepEqual(
    trialPlan.references.map((r) => [r.slot, r.characterName]),
    [
      [1, '林夏'],
      [2, '周远'],
      [3, '旁白'],
    ]
  );
  assert.equal(postCalls, 0);

  // 4b. 确认试制 seg2 -> 仅发起 1 次合成
  const trialRes = await episodes.confirmSegmentTrial({
    workId: work.id,
    episodeId,
    quoteId: trialPlan.quoteId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(trialRes.state, 'ready', JSON.stringify(trialRes));
  assert.equal(postCalls, 1);

  // 4c. 再次规划 seg2（forceRerecord=false 命中复用；forceRerecord=true 生成新报价）
  const reusedTrial = await episodes.planSegmentTrial({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
    segmentId: 'seg2',
    forceRerecord: false,
  });
  assert.equal(reusedTrial.ok, true);
  assert.equal(reusedTrial.reused, true);

  const forcedTrial = await episodes.planSegmentTrial({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
    segmentId: 'seg2',
    forceRerecord: true,
  });
  assert.equal(forcedTrial.ok, true);
  assert.equal(forcedTrial.reused, false);
  episodes.cancelTrialQuote({ workId: work.id, episodeId, quoteId: forcedTrial.quoteId });

  // 4d. 整集制作规划应自动复用已试制的 seg2，仅新录 seg1
  const producePlan = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
  });
  assert.equal(producePlan.ok, true);
  assert.equal(producePlan.mode, 'record_and_mix');
  assert.deepEqual(
    producePlan.recordSegments.map((s) => s.segmentId),
    ['seg1']
  );
  assert.deepEqual(
    producePlan.reuseSegments.map((s) => s.segmentId),
    ['seg2']
  );
  assert.equal(producePlan.newLineCount, 1);
  assert.equal(producePlan.reusedLineCount, 3);
  const produceConfirm = await episodes.confirmEpisodeProduce(
    {
      workId: work.id,
      episodeId,
      baseScriptRev: 1,
      mode: 'record_and_mix',
      quoteId: producePlan.quoteId,
      approveCost: true,
      consentToUpload: true,
    },
    () => {}
  );
  assert.equal(produceConfirm.state, 'ready', JSON.stringify(produceConfirm));
  assert.equal(postCalls, 2);

  // 4e. 全部段已录后，再次规划自动进入 remix_only，新录段为 0
  const remixPlan = await episodes.planEpisodeProduce({
    workId: work.id,
    episodeId,
    baseScriptRev: 1,
  });
  assert.equal(remixPlan.ok, true);
  assert.equal(remixPlan.mode, 'remix_only');
  assert.deepEqual(remixPlan.recordSegments, []);
  assert.deepEqual(
    remixPlan.reuseSegments.map((s) => s.segmentId),
    ['seg1', 'seg2']
  );

  // 5. 锁定 compileNextSegmentPrompt 槽位与格式基线
  const compiled = compileNextSegmentPrompt({
    sceneContext: '午夜旧宅',
    sceneDirection: '压低克制',
    carryIn: null,
    sceneSound: null,
    roleSlots: [
      { characterName: '林夏', slot: 1 },
      { characterName: '周远', slot: 2 },
      { characterName: '旁白', slot: 3 },
    ],
    lines: [
      { characterName: '林夏', direction: '紧促低声追问', body: '你不是说他今晚不回来吗？' },
      { characterName: '周远', direction: '迟疑半拍压低辩解', body: '我……我说的是明晚。' },
      { characterName: '旁白', direction: '收尾留白放慢', body: '屋里瞬间安静下来。' },
    ],
  });
  assert.match(compiled, /@voice1 说：“你不是说他今晚不回来吗？”/);
  assert.match(compiled, /@voice2 说：“我……我说的是明晚。”/);
  assert.match(compiled, /@voice3 说：“屋里瞬间安静下来。”/);
});

it('R1 基础设施：JobRegistry 生命周期/单调序号/归属取消与诊断日志敏感字段脱敏', async () => {
  const { createJobRegistry } = require('../../dist/infrastructure/jobs/index.js');
  const {
    clearDiagnostics,
    logDiagnostic,
    readRecentDiagnostics,
  } = require('../../dist/infrastructure/logging/index.js');

  const registry = createJobRegistry();
  const events = [];
  const off = registry.subscribe({ ownerKey: 'work:w1' }, (ev) =>
    events.push({ type: ev.type, seq: ev.seq, status: ev.job.status })
  );

  let resolveJob;
  const started = registry.start({
    id: 'job-test-1',
    kind: 'produce',
    label: '测试制作',
    ownerKey: 'work:w1',
    async run(handle) {
      handle.updateProgress('step-1');
      await new Promise((r) => {
        resolveJob = r;
      });
      handle.updateProgress('step-2');
      return { status: 'completed', detail: 'ok' };
    },
  });
  assert.equal(started.id, 'job-test-1');
  assert.equal(started.status, 'running');
  assert.equal(registry.findActiveByOwner('work:w1', 'produce')?.id, 'job-test-1');

  await new Promise((r) => setTimeout(r, 10));
  resolveJob();
  await new Promise((r) => setTimeout(r, 15));

  const done = registry.get('job-test-1');
  assert.equal(done.status, 'completed');
  assert.equal(done.detail, 'ok');
  assert.ok(done.seq >= 4);
  assert.equal(registry.findActiveByOwner('work:w1', 'produce'), null);
  // 校验 seq 单调递增
  for (let i = 1; i < events.length; i++) {
    assert.ok(events[i].seq > events[i - 1].seq);
  }
  off();

  // 归属取消测试
  let aborted = false;
  registry.start({
    id: 'job-test-2',
    kind: 'produce',
    label: '待取消任务',
    ownerKey: 'work:w2',
    async run(_handle, signal) {
      if (signal.aborted) {
        aborted = true;
        return;
      }
      await new Promise((resolve) => {
        signal.addEventListener('abort', () => {
          aborted = true;
          resolve();
        });
      });
    },
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(registry.cancelByOwner('work:w2', '用户取消'), 1);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(aborted, true);
  assert.equal(registry.get('job-test-2')?.status, 'killed');
  registry.dispose();

  // 诊断日志脱敏测试：禁止记录密钥、正文或音频数据
  clearDiagnostics();
  logDiagnostic('production', 'test-event', {
    durationMs: 42.7,
    meta: {
      segmentCount: 3,
      apiKey: 'sk-secret',
      manuscript: '完整小说正文',
      audioBase64: 'AAAABBBB',
      status: 'ok',
    },
  });
  const logs = readRecentDiagnostics('production');
  assert.equal(logs.length, 1);
  assert.equal(logs[0].durationMs, 43);
  assert.deepEqual(logs[0].meta, { segmentCount: 3, status: 'ok' });
});
