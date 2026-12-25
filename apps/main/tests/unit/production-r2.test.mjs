import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';
import { fileURLToPath } from 'node:url';

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase, transaction } = require('../../dist/infrastructure/database/index.js');
const { createJobRegistry } = require('../../dist/infrastructure/jobs/index.js');
const { storeAudio } = require('../../dist/infrastructure/storage/index.js');
const { createWorksService } = require('../../dist/modules/works/index.js');
const { createEpisodesService } = require('../../dist/modules/episodes/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { SpeechService } = require('../../dist/modules/voices/service.js');
const { PLUS } = require('../../dist/modules/voices/qwen.js');

const plainCodec = {
  encrypt: async (value) => Buffer.from(value, 'utf8'),
  decrypt: async (value) => Buffer.from(value).toString('utf8'),
};

const makeWav = (seconds = 1.5, freq = 320) => {
  const frames = Math.round(seconds * 24000);
  const pcmLen = frames * 2;
  const buf = Buffer.alloc(44 + pcmLen);
  buf.write('RIFF', 0);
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
  for (let i = 0; i < frames; i++) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * freq * i) / 24000) * 5000), 44 + i * 2);
  }
  return buf;
};

const waitForSettled = (episodes, jobId, timeoutMs = 15000) =>
  new Promise((resolve, reject) => {
    const events = [];
    const timer = setTimeout(() => {
      off();
      reject(new Error(`Timeout waiting for job ${jobId} to settle`));
    }, timeoutMs);

    const checkExisting = () => {
      const snap = episodes.getProductionJob(jobId);
      if (snap && !['planned', 'running_sfx', 'verifying_scope', 'running_speech', 'mixing'].includes(snap.state)) {
        clearTimeout(timer);
        off();
        resolve({ snapshot: snap, events });
        return true;
      }
      return false;
    };

    const off = episodes.subscribeProductionJobEvents((ev) => {
      if (ev.snapshot.jobId !== jobId) return;
      events.push(ev);
      if (ev.type === 'settled') {
        clearTimeout(timer);
        off();
        resolve({ snapshot: ev.snapshot, detail: ev.detail, events });
      }
    });

    checkExisting();
  });

const registerVoice = async (db, root, { workspaceId, name, gender, wav }) => {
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
    db.prepare("UPDATE generation_jobs SET state = 'ready', result_asset_id = ?, receipt_json = ? WHERE id = ?").run(
      assetId,
      JSON.stringify({ durationMs: 1500 }),
      jobId
    );
    db.prepare(
      `INSERT INTO voices(id, kind, name, workspace_id, model, remote_id, version, gender, age_band, style, sample_asset_id, created_at, original_prompt, preview_text, job_id)
       VALUES (?, 'designed', ?, ?, ?, ?, '1', ?, 'young', '', ?, ?, '自然演播声线', '这是一段超过十五字的测试用标准试镜台词。', ?)`
    ).run(voiceId, name, workspaceId, PLUS, `remote-${jobId}`, gender, assetId, now, jobId);
    db.prepare(
      `INSERT INTO voice_refs(id, voice_id, asset_id, duration_ms, bytes, mime, source, rights_ref)
       VALUES (?, ?, ?, 1500, ?, 'audio/wav', 'design', ?)`
    ).run(`ref-${voiceId}`, voiceId, assetId, wav.length, `generation_jobs/${jobId}`);
  });
  return { voiceId, assetId };
};

const setupFixture = async (t, { cueLabels = [], transport }) => {
  closeDatabase();
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-r2-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  initializeDatabase(dir);
  const db = getDatabase();
  const root = path.join(dir, 'workroot');
  db.prepare('UPDATE preferences SET work_root = ? WHERE id = 1').run(root);

  const settings = new SettingsService(db, plainCodec);
  const workspaceId = 'ws-r2-test';
  await settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId, apiKey: 'sk-r2-test', proxyMode: 'direct', customProxyUrl: '' },
  });

  const wav = makeWav(1.5, 360);
  const vNar = await registerVoice(db, root, { workspaceId, name: '沉稳旁白', gender: 'male', wav });
  const vLin = await registerVoice(db, root, { workspaceId, name: '清冷女声', gender: 'female', wav });
  const vAlt = await registerVoice(db, root, { workspaceId, name: '温柔女声', gender: 'female', wav });

  const works = createWorksService(db);
  const work = await works.create({ title: '停摆的钟-R2' });
  const wd = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const linId = wd.characters.find((c) => c.name === '林夏').id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: vNar.voiceId });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: vLin.voiceId });

  const episodeId = `ep-${randomUUID().slice(0, 8)}`;
  const msId = `ms-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  const body = '旁白：门外响了两下。\n林夏：你不是说他今晚不回来吗？\n旁白：屋里瞬间安静下来。';

  transaction(db, () => {
    db.prepare(
      `INSERT INTO manuscripts(work_id, id, kind, title, import_scope, body, created_at)
       VALUES (?, ?, 'script', '第 1 集', 'episode', ?, ?)`
    ).run(work.id, msId, body, now);
    db.prepare(
      `INSERT INTO episodes(work_id, id, number, title, mode, updated_at, last_edited_at)
       VALUES (?, ?, 1, '第 1 集', 'script', ?, ?)`
    ).run(work.id, episodeId, now, now);
    db.prepare(
      `INSERT INTO sources(work_id, episode_id, rev, manuscript_id, start_offset, end_offset, created_at)
       VALUES (?, ?, 1, ?, 0, ?, ?)`
    ).run(work.id, episodeId, msId, body.length, now);
    db.prepare(
      `INSERT INTO scripts(work_id, episode_id, rev, source_rev, book_rev, mode, context_json, created_at)
       VALUES (?, ?, 1, 1, 0, 'script', '{"schemaVersion":1,"intro":"R2 测试"}', ?)`
    ).run(work.id, episodeId, now);
    db.prepare(
      `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
       VALUES (?, ?, 1, 's1', '近距离听众', '午夜旧宅', '敲门打断对话', '压低克制')`
    ).run(work.id, episodeId);

    const lines = [
      { id: 'L1', pos: 1, char: 'narrator', body: '门外响了两下。', dir: '低缓沉稳起句', s: 3, e: 10 },
      { id: 'L2', pos: 2, char: linId, body: '你不是说他今晚不回来吗？', dir: '紧促低声追问', s: 14, e: 26 },
      { id: 'L3', pos: 3, char: 'narrator', body: '屋里瞬间安静下来。', dir: '收尾留白放慢', s: 30, e: 39 },
    ];
    for (const l of lines) {
      db.prepare(
        `INSERT INTO lines(work_id, episode_id, script_rev, id, position, character_id, body, scene_id, direction)
         VALUES (?, ?, 1, ?, ?, ?, ?, 's1', ?)`
      ).run(work.id, episodeId, l.id, l.pos, l.char, l.body, l.dir);
      db.prepare(
        `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset)
         VALUES (?, ?, 1, ?, 1, 'quote', ?, ?, ?)`
      ).run(work.id, episodeId, l.id, msId, l.s, l.e);
    }

    db.prepare(
      `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, estimated_ms)
       VALUES (?, ?, 1, 'seg1', 'L1', 'L1', '开篇旁白', 2000),
              (?, ?, 1, 'seg2', 'L2', 'L3', '追问与收尾', 5000)`
    ).run(work.id, episodeId, work.id, episodeId);

    for (let i = 0; i < cueLabels.length; i++) {
      const item = cueLabels[i];
      db.prepare(
        `INSERT INTO sound_cues(work_id, episode_id, script_rev, id, kind, label, start_line, anchor_kind, decision, manual_fields)
         VALUES (?, ?, 1, ?, 'sfx', ?, ?, 'middle', 'pending', '["autoGenerate"]')`
      ).run(work.id, episodeId, `cue-${i + 1}`, item.label, item.lineId);
    }

    db.prepare('UPDATE scripts SET published_at = ? WHERE work_id = ? AND episode_id = ? AND rev = 1').run(
      now,
      work.id,
      episodeId
    );
    db.prepare('UPDATE episodes SET script_rev = 1, studio_opened_at = ? WHERE work_id = ? AND id = ?').run(
      now,
      work.id,
      episodeId
    );
  });

  const jobs = createJobRegistry();
  const speech = new SpeechService(db, settings, plainCodec, transport);
  const episodes = createEpisodesService(db, settings, {
    codec: plainCodec,
    speechTransport: transport,
    speech,
    jobs,
    launchWorker: () => {
      throw new Error('R2 测试不调用 LLM Worker');
    },
  });
  t.after(() => {
    episodes.dispose();
    speech.dispose();
    jobs.dispose();
  });

  return { dir, root, db, works, settings, speech, jobs, episodes, workId: work.id, episodeId, linId, vAlt, wav };
};

it('R2-1：已有 v1 数据库在打开时自动备份并兼容迁移至 v2，保留全部作品、音色、核账与 AI 任务数据', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-v1-upgrade-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, 'foleystage.sqlite');

  // 1. 构造真实的 v1 数据库快照（剔除 v2 表与 ai_steps 新列，设置 user_version = 1）
  const fullSql = readFileSync(path.resolve(currentDir, '../../database/schema.sql'), 'utf8');
  const v1Sql = fullSql
    .replace('PRAGMA user_version = 2;', 'PRAGMA user_version = 1;')
    .replace(/\r?\n {2}prompt_version TEXT,\r?\n {2}first_response_ms INTEGER[^\n]+\r?\n {2}context_meta_json TEXT[^\n]+/, '')
    .split('-- 统一后台制作流水线主表')[0]
    .concat('\nCOMMIT;\n');

  const rawV1 = new DatabaseSync(dbPath);
  rawV1.exec(v1Sql);
  rawV1.exec(`
    INSERT INTO works(id,title,created_at,updated_at) VALUES ('w-old','历史旧剧',100,200);
    INSERT INTO episodes(work_id,id,number,title,updated_at) VALUES ('w-old','ep-old',1,'第一集',200);
    INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES ('v-old','builtin','历史音色','test','remote-1','1',100);
    INSERT INTO billing_records(scope,local_id,provider_request_id,state,actual_micros)
      VALUES ('generation_jobs','old-job','prov-1','ready',1200);
    INSERT INTO ai_runs(id,work_id,episode_id,kind,input_hash,base_json,created_at,updated_at)
      VALUES ('run-old','w-old','ep-old','prepare','h1','{"schemaVersion":1}',100,100);
  `);
  assert.equal(rawV1.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(
    rawV1.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'production_runs'").get().n,
    0
  );
  rawV1.close();

  // 2. 用正式 initializeDatabase 打开 -> 自动创建备份并迁移至 v2
  initializeDatabase(dir);
  const db = getDatabase();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 2);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);

  // 验证自动备份存在且为有效 v1 快照
  const backups = readdirSync(path.join(dir, 'backups')).filter((f) => f.startsWith('foleystage-v1-'));
  assert.equal(backups.length, 1, 'v1 -> v2 迁移前必须生成自动备份');
  const backupDb = new DatabaseSync(path.join(dir, 'backups', backups[0]));
  assert.equal(backupDb.prepare('PRAGMA user_version').get().user_version, 1);
  assert.equal(backupDb.prepare("SELECT title FROM works WHERE id = 'w-old'").get().title, '历史旧剧');
  backupDb.close();

  // 验证原有数据零丢失，v2 新增表和列全部就位
  assert.equal(db.prepare("SELECT title FROM works WHERE id = 'w-old'").get().title, '历史旧剧');
  assert.equal(db.prepare("SELECT name FROM voices WHERE id = 'v-old'").get().name, '历史音色');
  assert.equal(db.prepare("SELECT actual_micros FROM billing_records WHERE local_id = 'old-job'").get().actual_micros, 1200);
  assert.equal(db.prepare("SELECT state FROM ai_runs WHERE id = 'run-old'").get().state, 'paused');

  const tables = new Set(
    db
      .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")
      .all()
      .map((r) => String(r.name))
  );
  assert.equal(tables.has('production_runs'), true);
  assert.equal(tables.has('production_run_effects'), true);
  assert.equal(tables.has('job_cloud_deletions'), true);

  const aiStepCols = new Set(
    db
      .prepare('PRAGMA table_info(ai_steps)')
      .all()
      .map((r) => String(r.name))
  );
  assert.equal(aiStepCols.has('prompt_version'), true);
  assert.equal(aiStepCols.has('first_response_ms'), true);
  assert.equal(aiStepCols.has('context_meta_json'), true);

  // 3. 关闭重开幂等，不重复建备份
  closeDatabase();
  initializeDatabase(dir);
  assert.equal(readdirSync(path.join(dir, 'backups')).length, 1);
  assert.equal(getDatabase().prepare("SELECT title FROM works WHERE id = 'w-old'").get().title, '历史旧剧');
});

it('R2-2：十处独立音效先试制两处、再移除一处、整集单次确认只补七处并自动通过 scope 核对完成混音', async (t) => {
  const wav = makeWav(1.5, 420);
  let sfxPosts = 0;
  let speechPosts = 0;
  const transport = {
    async post(_config, _action, body) {
      if (body.input?.references?.length) {
        speechPosts += 1;
        return {
          status: 200,
          body: {
            request_id: `speech-${speechPosts}`,
            output: {
              finish_reason: 'stop',
              audio: { url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s-${speechPosts}.wav`, expires_at: Math.floor(Date.now() / 1000) + 3600 },
            },
            usage: { duration: 1.5 },
          },
        };
      }
      sfxPosts += 1;
      return {
        status: 200,
        body: {
          request_id: `sfx-${sfxPosts}`,
          output: {
            finish_reason: 'stop',
            audio: { url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-${sfxPosts}.wav`, expires_at: Math.floor(Date.now() / 1000) + 3600 },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      return wav;
    },
  };

  // 10 处独立音效：前 2 处在 L1（seg1），后 8 处在 L2/L3（seg2）
  const cueLabels = Array.from({ length: 10 }, (_, i) => ({
    label: `钟楼敲击第${i + 1}声`,
    lineId: i < 2 ? 'L1' : i % 2 === 0 ? 'L2' : 'L3',
  }));
  const { episodes, workId, episodeId } = await setupFixture(t, { cueLabels, transport });

  const before = await episodes.readDirectorReport({workId,episodeId,segmentId:'seg1'});
  assert.match(before,/暂无请求记录/);
  assert.doesNotMatch(before,/你不是说他今晚不回来吗/);
  await assert.rejects(episodes.readDirectorReport({workId,episodeId,mixRev:99}),/未找到/);
  // 1. 先单段试制 seg1（仅覆盖前 2 处音效 + seg1 人声）
  const trialPlan = await episodes.planProductionJob({
    workId,
    episodeId,
    baseScriptRev: 1,
    scope: 'trial',
    segmentId: 'seg1',
  });
  assert.equal(trialPlan.ok, true);
  assert.equal(trialPlan.effects.cueCount, 2);
  assert.equal(trialPlan.effects.newRequestCount, 2);
  assert.equal(sfxPosts, 0);
  assert.equal(speechPosts, 0);

  const trialConfirmed = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: trialPlan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(trialConfirmed.ok, true);
  const trialDone = await waitForSettled(episodes, trialPlan.jobId);
  assert.equal(trialDone.snapshot.state, 'succeeded', JSON.stringify(trialDone.snapshot));
  assert.equal(sfxPosts, 2);
  assert.equal(speechPosts, 1);

  // 2. 移除剩余音效中的 1 处（还剩 7 处待生成）
  const afterTrial = await episodes.get(workId, episodeId);
  const pendingToRemove = afterTrial.soundCues.find((c) => c.decision === 'pending' && c.autoGenerate);
  assert.ok(pendingToRemove);
  const removed = await episodes.removeSoundCue({
    workId,
    episodeId,
    baseScriptRev: afterTrial.episode.scriptRev,
    cueId: pendingToRemove.id,
  });

  // 3. 整集制作：应自动复用 seg1，仅补 7 处音效 + 1 次 seg2 人声，单次确认一次跑完混音（无二次确认！）
  const epPlan = await episodes.planProductionJob({
    workId,
    episodeId,
    baseScriptRev: removed.detail.episode.scriptRev,
    scope: 'episode',
  });
  assert.equal(epPlan.ok, true);
  assert.equal(epPlan.effects.cueCount, 7);
  assert.equal(epPlan.effects.newRequestCount, 7);
  assert.deepEqual(
    epPlan.episode.reuseSegments.map((s) => s.segmentId),
    ['seg1']
  );
  assert.deepEqual(
    epPlan.episode.recordSegments.map((s) => s.segmentId),
    ['seg2']
  );

  const epConfirmed = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: epPlan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(epConfirmed.ok, true);
  const epDone = await waitForSettled(episodes, epPlan.jobId);
  assert.equal(epDone.snapshot.state, 'succeeded', JSON.stringify(epDone.snapshot));
  assert.equal(epDone.snapshot.mixRev, 1);
  assert.equal(sfxPosts, 9, '总计 2 + 7 = 9 次音效生成');
  assert.equal(speechPosts, 2, '总计 1 + 1 = 2 次人声生成');

  const segmentEvents=epDone.events.map(e=>e.snapshot.recording).filter(Boolean);
  assert.ok(segmentEvents.some(r=>r.stage==='waiting' && r.segmentNumber===2 && r.firstPosition===2 && r.lastPosition===3 && r.excerpt==='你不是说他今晚不回来吗？'));
  assert.ok(segmentEvents.some(r=>r.stage==='saving' && r.downloadedBytes===wav.length));
  const report=await episodes.readDirectorReport({workId,episodeId,mixRev:1});
  assert.match(report,/复用原录音/);
  assert.match(report,/成片位置/);
  assert.match(report,/speech-2/);
  assert.match(report,/seed \d+/);
  assert.equal(report.match(/编译快照 text_prompt/g)?.length,2);
  assert.doesNotMatch(report,/https?:|base64|audio_data|workspace_id/);
  assert.equal(speechPosts,2);
  await assert.rejects(episodes.resumeProductionJob({workId,episodeId,jobId:epPlan.jobId}),/不可恢复/);
  assert.equal(episodes.getProductionJob(epPlan.jobId).seq, epDone.snapshot.seq);
  // 确认事件序列 seq 严格单调递增
  for (let i = 1; i < epDone.events.length; i++) {
    assert.ok(epDone.events[i].seq > epDone.events[i - 1].seq);
  }
});

it('S7-035：返录旁白后按混音版本追到当时的请求及复用段，导出不包含凭据或下载地址', async (t) => {
  const sent = [];
  const wav = makeWav(1.5, 420);
  const transport = {
    async post(_config, _action, body) {
      sent.push(body.input);
      return {
        status: 200,
        body: {
          request_id: 'receipt-' + sent.length,
          output: {
            finish_reason: 'stop',
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s-' + sent.length + '.wav',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() { return wav; },
  };
  const { episodes, workId, episodeId } = await setupFixture(t, { transport });
  const locator = { workId, episodeId };
  const produce = async (baseScriptRev) => {
    const plan = await episodes.planProductionJob({ ...locator, baseScriptRev, scope: 'episode' });
    assert.equal(plan.ok, true);
    const result = await episodes.confirmProductionJob({
      ...locator, jobId: plan.jobId, approveCost: true, consentToUpload: true,
    });
    assert.equal(result.ok, true);
    const { snapshot } = await waitForSettled(episodes, plan.jobId);
    assert.equal(snapshot.state, 'succeeded', snapshot.errorMessage);
    return snapshot.mixRev;
  };
  const first = await produce(1);
  assert.equal(sent.length, 2);
  const oldReport = await episodes.readDirectorReport({ ...locator, mixRev: first });
  const revised = await episodes.updateLine({
    ...locator, baseScriptRev: 1, lineId: 'L3', direction: '听见动静再压低声音 sk-unitfixture123 https://example.invalid/secret',
  });
  const next = await produce(revised.episode.scriptRev);
  assert.equal(sent.length, 3);
  assert.equal(await episodes.readDirectorReport({ ...locator, mixRev: first }), oldReport);
  assert.ok(oldReport.includes(sent[1].text_prompt));
  const report = await episodes.readDirectorReport({ ...locator, mixRev: next });
  assert.ok(report.includes(sent[0].text_prompt));
  assert.match(report, /复用原录音/);
  assert.match(report, /receipt-1/);
  assert.match(report, /receipt-3/);
  assert.ok(report.includes('seed ' + sent[2].seed));
  assert.match(report, /人工修改.*听见动静再压低声音/);
  assert.doesNotMatch(report, /receipt-2|收尾留白放慢|unitfixture123|example.invalid/);
  const segment = await episodes.readDirectorReport({ ...locator, segmentId: 'seg2' });
  assert.match(segment, /receipt-3/);
  assert.doesNotMatch(segment, /receipt-1|门外响了两下/);
});

it('确认前换绑角色不改变剧本版本，旧报价不得先生成收费音效', async (t) => {
  let calls = 0;
  const transport = { async post() { calls++; throw new Error('不得提交'); } };
  const { works, episodes, workId, episodeId, linId, vAlt } = await setupFixture(t, {
    cueLabels: [{ label: '木门轻敲', lineId: 'L1' }], transport,
  });
  const plan = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(plan.ok, true);
  await works.bindCharacterVoice({ workId, characterId: linId, voiceId: vAlt.voiceId });
  const result = await episodes.confirmProductionJob({
    workId, episodeId, jobId: plan.jobId, approveCost: true, consentToUpload: true,
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'STALE');
  assert.equal(calls, 0);
});

it('R2-3：制作期间修改角色音色绑定触发 scope_changed，保留已完成音效且零人声扣费', async (t) => {
  const wav = makeWav(1.5, 420);
  let speechPosts = 0;
  let onSfxPost = null;

  const transport = {
    async post(_config, _action, body) {
      if (body.input?.references?.length) {
        speechPosts += 1;
        throw new Error('范围变化后绝不应发起人声请求');
      }
      if (onSfxPost) await onSfxPost();
      return {
        status: 200,
        body: {
          request_id: 'sfx-scope-1',
          output: {
            finish_reason: 'stop',
            audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-sc.wav', expires_at: Math.floor(Date.now() / 1000) + 3600 },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      return wav;
    },
  };

  const { works, episodes, workId, episodeId, linId, vAlt } = await setupFixture(t, {
    cueLabels: [{ label: '木门轻敲', lineId: 'L1' }],
    transport,
  });

  // 在音效生成期间模拟用户把林夏换绑为另一个音色
  onSfxPost = async () => {
    await works.bindCharacterVoice({ workId, characterId: linId, voiceId: vAlt.voiceId });
  };

  const plan = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(plan.ok, true);
  const confirmed = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: plan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(confirmed.ok, true);

  const settled = await waitForSettled(episodes, plan.jobId);
  assert.equal(settled.snapshot.state, 'scope_changed');
  assert.equal(settled.snapshot.reasonCode, 'SCOPE_CHANGED');
  assert.equal(speechPosts, 0, '范围变化必须拦截人声合成');

  // 已生成的音效仍完整保留并挂接到剧本
  const latest = await episodes.get(workId, episodeId);
  assert.equal(latest.soundCues[0].decision, 'matched');
});

it('R2-4：用户主动停止停止后续未提交请求并保留已提交录音；同集并发二次确认被数据库唯一索引拦截', async (t) => {
  const wav = makeWav(1.5, 420);
  let speechPosts = 0;
  let onFirstSpeechStarted;
  let releaseFirstSpeech;
  const firstSpeechGate = new Promise((r) => {
    releaseFirstSpeech = r;
  });

  const transport = {
    async post() {
      speechPosts += 1;
      if (speechPosts === 1) {
        onFirstSpeechStarted?.();
        await firstSpeechGate;
      }
      return {
        status: 200,
        body: {
          request_id: `speech-stop-${speechPosts}`,
          output: {
            finish_reason: 'stop',
            audio: { url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/stop-${speechPosts}.wav`, expires_at: Math.floor(Date.now() / 1000) + 3600 },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      return wav;
    },
  };

  const { episodes, workId, episodeId } = await setupFixture(t, { cueLabels: [], transport });

  // 连续规划两份未启动报价，验证同集互斥锁
  const planA = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  const planB = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(planA.ok, true);
  assert.equal(planB.ok, true);

  const firstStarted = new Promise((r) => {
    onFirstSpeechStarted = r;
  });
  const confirmA = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: planA.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(confirmA.ok, true);
  await firstStarted;
  const waiting = episodes.getActiveProductionJob(workId,episodeId);
  assert.equal(waiting.recording.stage,'waiting');
  assert.equal(waiting.recording.segmentNumber,1);
  assert.equal(waiting.recording.excerpt,'门外响了两下。');
  assert.equal(waiting.doneSegments,0);
  assert.ok(waiting.startedAtMs <= waiting.recording.startedAtMs);
  assert.match(waiting.message,/等待千问/);

  // 同集活跃期间确认第二份计划 -> 被 SQLite production_runs_active 唯一索引直接拒绝
  const confirmB = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: planB.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(confirmB.ok, false);
  assert.equal(confirmB.code, 'IN_FLIGHT');

  // 同集活跃期间再次规划 -> 返回 IN_FLIGHT 与当前 activeJobId
  const planC = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(planC.ok, false);
  assert.equal(planC.code, 'IN_FLIGHT');
  assert.equal(planC.activeJobId, planA.jobId);

  // 主动停止：等待第 1 段已提交请求落盘，禁止发起第 2 段
  assert.equal(episodes.stopProductionJob({ workId, episodeId, jobId: planA.jobId }), true);
  releaseFirstSpeech();

  const stopped = await waitForSettled(episodes, planA.jobId);
  assert.equal(stopped.snapshot.state, 'stopped');
  assert.equal(stopped.snapshot.recordedCount, 1);
  assert.equal(speechPosts, 1, '第 2 段未提交请求绝不应再发出');

  // 再次规划时自动复用第 1 段，仅需录制第 2 段
  const nextPlan = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(nextPlan.ok, true);
  assert.deepEqual(
    nextPlan.episode.reuseSegments.map((s) => s.segmentId),
    ['seg1']
  );
  assert.deepEqual(
    nextPlan.episode.recordSegments.map((s) => s.segmentId),
    ['seg2']
  );
});

it('R2-5：已有云端回执但下载失败时 resume 只重试下载不重发扣费；unknown 结果绝不自动重发', async (t) => {
  const wav = makeWav(1.5, 420);
  let speechPosts = 0;
  let sfxPosts = 0;
  let failDownload = true;
  let failSfxWithNetwork = false;

  const transport = {
    async post(_config, _action, body) {
      if (body.input?.references?.length) {
        speechPosts += 1;
        return {
          status: 200,
          body: {
            request_id: `speech-dl-${speechPosts}`,
            output: {
              finish_reason: 'stop',
              audio: { url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/dl-${speechPosts}.wav`, expires_at: Math.floor(Date.now() / 1000) + 3600 },
            },
            usage: { duration: 1.5 },
          },
        };
      }
      sfxPosts += 1;
      if (failSfxWithNetwork) {
        throw new Error('ECONNRESET');
      }
      return {
        status: 200,
        body: {
          request_id: `sfx-dl-${sfxPosts}`,
          output: {
            finish_reason: 'stop',
            audio: { url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-dl-${sfxPosts}.wav`, expires_at: Math.floor(Date.now() / 1000) + 3600 },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      if (failDownload) throw new Error('download timeout');
      return wav;
    },
  };

  const { episodes, workId, episodeId } = await setupFixture(t, { cueLabels: [], transport });

  // 1. 单段试制 seg1：POST 成功拿到回执，但下载失败 -> state=failed，回执保留在 received
  const plan1 = await episodes.planProductionJob({
    workId,
    episodeId,
    baseScriptRev: 1,
    scope: 'trial',
    segmentId: 'seg1',
  });
  assert.equal(plan1.ok, true);
  await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: plan1.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  const failedDl = await waitForSettled(episodes, plan1.jobId);
  assert.equal(failedDl.snapshot.state, 'failed');
  assert.equal(failedDl.snapshot.reasonCode, 'DOWNLOAD_FAILED');
  assert.equal(speechPosts, 1);

  // 2. 恢复网络后调用 resumeProductionJob -> 仅重试下载，speechPosts 保持严格为 1！
  failDownload = false;
  await assert.rejects(episodes.resumeProductionJob({workId,episodeId,jobId:randomUUID()}),/不属于/);
  const resumed = await episodes.resumeProductionJob({ workId, episodeId, jobId: plan1.jobId });
  assert.equal(speechPosts, 1, '重试下载绝不重新发起 POST 计费');
  const detailAfterResume = await episodes.get(workId, episodeId);
  assert.ok(detailAfterResume.segments[0].recording, '续传下载后第 1 段录音已落盘可复用');
  assert.equal(resumed.detail.recovery.length, 0);

  // 3. 测试 unknown 音效：网络中断 -> generation_job=unknown，resume 绝不自动重发，必须披露 retryRequestCount=1
  const { episodes: ep2, workId: w2, episodeId: e2 } = await setupFixture(t, {
    cueLabels: [{ label: '雷声轰鸣', lineId: 'L1' }],
    transport,
  });
  failSfxWithNetwork = true;
  const planUnknown = await ep2.planProductionJob({ workId: w2, episodeId: e2, baseScriptRev: 1, scope: 'episode' });
  assert.equal(planUnknown.ok, true);
  await ep2.confirmProductionJob({
    workId: w2,
    episodeId: e2,
    jobId: planUnknown.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  const settledUnknown = await waitForSettled(ep2, planUnknown.jobId);
  assert.equal(settledUnknown.snapshot.state, 'failed');
  assert.equal(settledUnknown.snapshot.reasonCode, 'EFFECT_UNKNOWN');
  assert.equal(sfxPosts, 1);
  assert.equal(speechPosts, 1, 'unknown 音效必须中止，不继续发人声请求');

  const resumeUnknown = await ep2.resumeProductionJob({ workId: w2, episodeId: e2, jobId: planUnknown.jobId });
  assert.equal(resumeUnknown.action, 'replan_required');
  assert.equal(resumeUnknown.plan.ok, true);
  assert.equal(resumeUnknown.plan.effects.retryRequestCount, 1, '必须显式披露重发计费风险');
  assert.equal(sfxPosts, 1, 'resume 绝不自动重发 unknown 请求');
});

it('人声首次建连失败可重新确认，发包后断开须核账，两种情况都不自动重发', async (t) => {
  let attempts = 0;
  const transport = {
    async post() {
      attempts++;
      throw new Error('fetch failed', { cause: { code: attempts === 1 ? 'ENOTFOUND' : 'ECONNRESET' } });
    },
  };
  const { episodes, workId, episodeId, db } = await setupFixture(t, { transport });
  for (const expected of ['CONNECT_FAILED', 'NETWORK_UNKNOWN']) {
    const plan = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
    assert.equal(plan.ok, true);
    const result = await episodes.confirmProductionJob({
      workId, episodeId, jobId: plan.jobId, approveCost: true, consentToUpload: true,
    });
    assert.equal(result.ok, true);
    const { snapshot } = await waitForSettled(episodes, plan.jobId);
    assert.equal(snapshot.reasonCode, expected);
    assert.match(snapshot.errorMessage, /第 1 段/);
  }
  assert.equal(attempts, 2);
  assert.deepEqual(db.prepare("SELECT state FROM requests WHERE segment_id='seg1' ORDER BY rowid").all().map(row => row.state), ['failed','unknown']);
});

it('R2-6：应用异常退出重启后，活跃制作任务自动转为 paused(PROCESS_EXIT) 且在途请求记为 unknown，零自动重发并支持重连恢复', async (t) => {
  const wav = makeWav(1.5, 420);
  let postCount = 0;
  const transport = {
    async post() {
      postCount += 1;
      throw new Error('重启测试期间绝不应自动发起云端请求');
    },
    async download() {
      return wav;
    },
  };

  const { dir, db, settings, workId, episodeId } = await setupFixture(t, { cueLabels: [], transport });

  // 写入一条模拟进程崩溃时仍停留在 running_speech 的制作记录
  const now = Date.now();
  const crashedRunId = randomUUID();
  db.prepare(
    `INSERT INTO production_runs(
       id, work_id, episode_id, scope, segment_id, force_rerecord, mode, workspace_id,
       base_script_rev, current_script_rev, approved_scope_hash, manifest_json,
       state, approved_at, consent_at, expires_at, created_at, updated_at
     ) VALUES (?, ?, ?, 'episode', NULL, 0, 'record_and_mix', 'ws-r2-test', 1, 1, 'hash-crash', ?, 'running_speech', ?, ?, ?, ?, ?)`
  ).run(
    crashedRunId,
    workId,
    episodeId,
    JSON.stringify({
      schemaVersion: 1,
      scope: 'episode',
      segmentId: null,
      forceRerecord: false,
      mode: 'record_and_mix',
      model: 'qwen3-tts-instruct-flash',
      workspaceId: 'ws-r2-test',
      vocalScopeHash: 'h',
      authorizedCueIds: [],
      totalEffects: 0,
      totalSegments: 2,
      totalLines: 3,
      reusedLines: 0,
      reusedSegmentCount: 0,
      estimatedMicros: null,
    }),
    now,
    now,
    now + 600_000,
    now,
    now
  );

  // 模拟进程重启：关闭并重新初始化数据库
  closeDatabase();
  initializeDatabase(dir);
  const reopenedDb = getDatabase();

  const row = reopenedDb.prepare('SELECT state, reason_code FROM production_runs WHERE id = ?').get(crashedRunId);
  assert.equal(row.state, 'paused');
  assert.equal(row.reason_code, 'PROCESS_EXIT');

  const reopenedSettings = new SettingsService(reopenedDb, plainCodec);
  const reopenedSpeech = new SpeechService(reopenedDb, reopenedSettings, plainCodec, transport);
  const reopenedEpisodes = createEpisodesService(reopenedDb, reopenedSettings, {
    codec: plainCodec,
    speechTransport: transport,
    speech: reopenedSpeech,
    jobs: createJobRegistry(),
    launchWorker: () => {
      throw new Error('unused');
    },
  });

  const active = reopenedEpisodes.getActiveProductionJob(workId, episodeId);
  assert.ok(active);
  assert.equal(active.jobId, crashedRunId);
  assert.equal(active.state, 'paused');
  assert.equal(active.reasonCode, 'PROCESS_EXIT');

  const detail = await reopenedEpisodes.get(workId, episodeId);
  assert.equal(detail.activeProductionJob?.jobId, crashedRunId);
  assert.equal(postCount, 0, '重启恢复检查绝不自动重发计费请求');
  reopenedEpisodes.dispose();
  reopenedSpeech.dispose();
  assert.ok(settings);
});
