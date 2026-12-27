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
const {
  initializeDatabase,
  getDatabase,
  closeDatabase,
  transaction,
} = require('../../dist/infrastructure/database/index.js');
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

const setupFixture = async (
  t,
  { cueLabels = [], transport, segmentCount = 2, effectConcurrency, narration, review = true, performance }
) => {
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
  const work = await works.create({ speechEngine: 'qwen', title: '停摆的钟-R2' });
  const wd = await works.saveCharacter({ workId: work.id, name: '林夏', roleType: 'lead' });
  const linId = wd.characters.find((c) => c.name === '林夏').id;
  await works.bindCharacterVoice({ workId: work.id, characterId: 'narrator', voiceId: vNar.voiceId });
  await works.bindCharacterVoice({ workId: work.id, characterId: linId, voiceId: vLin.voiceId });

  const episodeId = `ep-${randomUUID().slice(0, 8)}`;
  const msId = `ms-${randomUUID().slice(0, 8)}`;
  const now = Date.now();
  let body = '旁白：门外响了两下。\n林夏：你不是说他今晚不回来吗？\n旁白：屋里瞬间安静下来。';
  if (narration) body = narration.map(([speaker, line]) => speaker + '：' + line).join('\n');
  const extraLines = Array.from({ length: segmentCount - 2 }, (_, i) => {
    const pos = i + 4;
    const text = '钟楼又响了第' + (pos - 1) + '声。';
    body += '\n旁白：' + text;
    return {
      id: 'L' + pos,
      pos,
      char: 'narrator',
      body: text,
      dir: '缓缓讲述',
      s: body.length - text.length,
      e: body.length,
    };
  });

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
       VALUES (?, ?, 1, 1, 0, 'script', ?, ?)`
    ).run(work.id, episodeId, JSON.stringify({ schemaVersion: 1, intro: 'R2 测试', performance }), now);
    db.prepare(
      `INSERT INTO scenes(work_id, episode_id, script_rev, id, listener, context, turning_point, direction)
       VALUES (?, ?, 1, 's1', '近距离听众', '午夜旧宅', '敲门打断对话', '压低克制')`
    ).run(work.id, episodeId);

    let offset = 0;
    const lines = narration
      ? narration.map(([speaker, text, dir], index) => {
          const s = offset + speaker.length + 1;
          offset = s + text.length + 1;
          return {
            id: 'L' + (index + 1),
            pos: index + 1,
            char: speaker === '旁白' ? 'narrator' : linId,
            body: text,
            dir,
            s,
            e: s + text.length,
          };
        })
      : [
          { id: 'L1', pos: 1, char: 'narrator', body: '门外响了两下。', dir: '低缓沉稳起句', s: 3, e: 10 },
          { id: 'L2', pos: 2, char: linId, body: '你不是说他今晚不回来吗？', dir: '紧促低声追问', s: 14, e: 26 },
          { id: 'L3', pos: 3, char: 'narrator', body: '屋里瞬间安静下来。', dir: '收尾留白放慢', s: 30, e: 39 },
        ];
    for (const l of [...lines, ...extraLines]) {
      db.prepare(
        `INSERT INTO lines(work_id, episode_id, script_rev, id, position, character_id, body, scene_id, direction)
         VALUES (?, ?, 1, ?, ?, ?, ?, 's1', ?)`
      ).run(work.id, episodeId, l.id, l.pos, l.char, l.body, l.dir);
      db.prepare(
        `INSERT INTO line_sources(work_id, episode_id, script_rev, line_id, ordinal, relation, manuscript_id, start_offset, end_offset)
         VALUES (?, ?, 1, ?, 1, 'quote', ?, ?, ?)`
      ).run(work.id, episodeId, l.id, msId, l.s, l.e);
    }

    if (narration)
      db.prepare(
        "INSERT INTO segments(work_id,episode_id,script_rev,id,first_line,last_line,reason,estimated_ms) VALUES (?,?,1,'seg1','L1',?,'连贯讲述',20000)"
      ).run(work.id, episodeId, lines.at(-1).id);
    else
      db.prepare(
        `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, estimated_ms)
       VALUES (?, ?, 1, 'seg1', 'L1', 'L1', '开篇旁白', 2000),
              (?, ?, 1, 'seg2', 'L2', 'L3', '追问与收尾', 5000)`
      ).run(work.id, episodeId, work.id, episodeId);

    for (const line of extraLines) {
      db.prepare(
        `INSERT INTO segments(work_id, episode_id, script_rev, id, first_line, last_line, reason, estimated_ms)
         VALUES (?, ?, 1, ?, ?, ?, '独立旁白', 2000)`
      ).run(work.id, episodeId, 'seg' + (line.pos - 1), line.id, line.id);
    }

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
    effectConcurrency,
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

  if (review) await episodes.reviewSpeakers({ workId: work.id, episodeId, baseScriptRev: 1, action: 'confirm' });
  return { dir, root, db, works, settings, speech, jobs, episodes, workId: work.id, episodeId, linId, vAlt, wav };
};

it('R2-1：已有 v1 数据库在打开时自动备份并兼容迁移至 v5，保留全部作品、音色、核账与 AI 任务数据', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'foleystage-v1-upgrade-'));
  t.after(() => {
    closeDatabase();
    rmSync(dir, { recursive: true, force: true });
  });
  const dbPath = path.join(dir, 'foleystage.sqlite');

  // 1. 构造真实的 v1 数据库快照（剔除 v2 表与 ai_steps 新列，设置 user_version = 1）
  const fullSql = readFileSync(path.resolve(currentDir, '../../database/schema.sql'), 'utf8');
  const v1Sql = fullSql
    .replace('PRAGMA user_version = 6;', 'PRAGMA user_version = 1;')
    .replace(/(remote_receipt TEXT,)[^]*?(\s+actual_micros INTEGER)/, '$1$2')
    .replace(
      /\r?\n {2}prompt_version TEXT,\r?\n {2}first_response_ms INTEGER[^\n]+\r?\n {2}context_meta_json TEXT[^\n]+/,
      ''
    )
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
  assert.equal(rawV1.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name = 'production_runs'").get().n, 0);
  rawV1.close();

  // 2. 用正式 initializeDatabase 打开 -> 自动创建备份并迁移至 v5
  initializeDatabase(dir);
  const db = getDatabase();
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 6);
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
  assert.equal(
    db.prepare("SELECT actual_micros FROM billing_records WHERE local_id = 'old-job'").get().actual_micros,
    1200
  );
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
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/s-${speechPosts}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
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
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-${sfxPosts}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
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

  const before = await episodes.readDirectorReport({ workId, episodeId, segmentId: 'seg1' });
  assert.match(before, /暂无请求记录/);
  assert.doesNotMatch(before, /你不是说他今晚不回来吗/);
  await assert.rejects(episodes.readDirectorReport({ workId, episodeId, mixRev: 99 }), /未找到/);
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

  const segmentEvents = epDone.events.map((e) => e.snapshot.recording).filter(Boolean);
  assert.ok(
    segmentEvents.some(
      (r) =>
        r.stage === 'waiting' &&
        r.segmentNumber === 2 &&
        r.firstPosition === 2 &&
        r.lastPosition === 3 &&
        r.excerpt === '你不是说他今晚不回来吗？'
    )
  );
  assert.ok(segmentEvents.some((r) => r.stage === 'saving' && r.downloadedBytes === wav.length));
  const report = await episodes.readDirectorReport({ workId, episodeId, mixRev: 1 });
  assert.match(report, /复用原录音/);
  assert.match(report, /成片位置/);
  assert.match(report, /speech-2/);
  assert.match(report, /seed \d+/);
  assert.equal(report.match(/编译快照 text_prompt/g)?.length, 2);
  assert.doesNotMatch(report, /https?:|base64|audio_data|workspace_id/);
  assert.equal(speechPosts, 2);
  await assert.rejects(episodes.resumeProductionJob({ workId, episodeId, jobId: epPlan.jobId }), /不可恢复/);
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
    async download() {
      return wav;
    },
  };
  const { episodes, workId, episodeId } = await setupFixture(t, { transport });
  const locator = { workId, episodeId };
  const produce = async (baseScriptRev) => {
    const plan = await episodes.planProductionJob({ ...locator, baseScriptRev, scope: 'episode' });
    assert.equal(plan.ok, true);
    const result = await episodes.confirmProductionJob({
      ...locator,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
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
    ...locator,
    baseScriptRev: 1,
    lineId: 'L3',
    direction:
      '听见动静再压低声音 sk-unitfixture123 https://example.invalid/secret Authorization: Bearer testauth123 C:\\Test Data\\secret.wav',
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
  assert.doesNotMatch(report, /receipt-2|收尾留白放慢|unitfixture123|example.invalid|testauth123|secret.wav/);
  const segment = await episodes.readDirectorReport({ ...locator, segmentId: 'seg2' });
  assert.match(segment, /receipt-3/);
  assert.doesNotMatch(segment, /receipt-1|门外响了两下/);
  const selection = await episodes.readDirectorReport({ ...locator, mixRev: first, range: [2, 2] });
  assert.match(selection, /receipt-2/);
  assert.doesNotMatch(selection, /receipt-1|receipt-3|门外响了两下|编导依据|本次制作/);
  for (const range of [
    [0, 1],
    [2, 1],
    [1, 3],
  ]) {
    await assert.rejects(episodes.readDirectorReport({ ...locator, range }));
  }
});

it('确认前换绑角色不改变剧本版本，旧报价不得先生成收费音效', async (t) => {
  let calls = 0;
  const transport = {
    async post() {
      calls++;
      throw new Error('不得提交');
    },
  };
  const { works, episodes, workId, episodeId, linId, vAlt } = await setupFixture(t, {
    cueLabels: [{ label: '木门轻敲', lineId: 'L1' }],
    transport,
  });
  const plan = await episodes.planProductionJob({ workId, episodeId, baseScriptRev: 1, scope: 'episode' });
  assert.equal(plan.ok, true);
  await works.bindCharacterVoice({ workId, characterId: linId, voiceId: vAlt.voiceId });
  const result = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: plan.jobId,
    approveCost: true,
    consentToUpload: true,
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
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-sc.wav',
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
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
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/stop-${speechPosts}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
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
  const waiting = episodes.getActiveProductionJob(workId, episodeId);
  assert.equal(waiting.recording.stage, 'waiting');
  assert.equal(waiting.recording.segmentNumber, 1);
  assert.equal(waiting.recording.excerpt, '门外响了两下。');
  assert.equal(waiting.doneSegments, 0);
  assert.ok(waiting.startedAtMs <= waiting.recording.startedAtMs);
  assert.match(waiting.message, /等待千问/);

  // 同集任务活跃时优先返回 IN_FLIGHT，不能因已发出请求误报为范围发生变化。
  const confirmB = await episodes.confirmProductionJob({
    workId,
    episodeId,
    jobId: planB.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(confirmB.ok, false);
  assert.equal(confirmB.code, 'IN_FLIGHT');
  assert.equal(confirmB.snapshot.jobId, planA.jobId);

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
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/dl-${speechPosts}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + 3600,
              },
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
            audio: {
              url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sfx-dl-${sfxPosts}.wav`,
              expires_at: Math.floor(Date.now() / 1000) + 3600,
            },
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
  await assert.rejects(episodes.resumeProductionJob({ workId, episodeId, jobId: randomUUID() }), /不属于/);
  const resumed = await episodes.resumeProductionJob({ workId, episodeId, jobId: plan1.jobId });
  assert.equal(speechPosts, 1, '重试下载绝不重新发起 POST 计费');
  const detailAfterResume = await episodes.get(workId, episodeId);
  assert.ok(detailAfterResume.segments[0].recording, '续传下载后第 1 段录音已落盘可复用');
  assert.equal(resumed.detail.recovery.length, 0);

  // 3. 测试 unknown 音效：网络中断 -> generation_job=unknown，resume 绝不自动重发，必须披露 retryRequestCount=1
  const {
    episodes: ep2,
    workId: w2,
    episodeId: e2,
  } = await setupFixture(t, {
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
      workId,
      episodeId,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
    });
    assert.equal(result.ok, true);
    const { snapshot } = await waitForSettled(episodes, plan.jobId);
    assert.equal(snapshot.reasonCode, expected);
    assert.match(snapshot.errorMessage, /第 1 段/);
  }
  assert.equal(attempts, 2);
  assert.deepEqual(
    db
      .prepare("SELECT state FROM requests WHERE segment_id='seg1' ORDER BY rowid")
      .all()
      .map((row) => row.state),
    ['failed', 'unknown']
  );
});

it('A1：整集首段未知后按请求核账，重算保留八个音效，另一段可独立试制且下载不重发', async (t) => {
  const wav = makeWav();
  let vocalPosts = 0;
  let effects = 0;
  let failDownload = false;
  const transport = {
    async post(_config, _action, body) {
      const vocal = !!body.input?.references?.length;
      if (vocal && [1, 4].includes(++vocalPosts)) throw new Error('ECONNRESET');
      const id = vocal ? 'voice-' + vocalPosts : 'sound-' + ++effects;
      return {
        status: 200,
        body: {
          request_id: id,
          output: {
            finish_reason: 'stop',
            audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/' + id + '.wav' },
          },
          usage: { duration: 1.5 },
        },
      };
    },
    async download() {
      if (failDownload) throw new Error('download interrupted');
      return wav;
    },
  };
  const cueLabels = Array.from({ length: 8 }, (_, i) => ({ label: '云层中第' + i + '道雷声', lineId: 'L1' }));
  const { episodes, workId, episodeId, db } = await setupFixture(t, { transport, cueLabels });
  const locator = { workId, episodeId };
  const plan = async (segmentId, forceRerecord = false) =>
    episodes.planProductionJob({
      ...locator,
      forceRerecord,
      baseScriptRev: (await episodes.get(workId, episodeId)).episode.scriptRev,
      ...(segmentId ? { scope: 'trial', segmentId } : { scope: 'episode' }),
    });
  const run = async (proposal) => {
    assert.equal(proposal.ok, true);
    const { jobId } = proposal;
    const confirmation = await episodes.confirmProductionJob({
      ...locator,
      jobId,
      approveCost: true,
      consentToUpload: true,
    });
    assert.equal(confirmation.ok, true);
    return waitForSettled(episodes, jobId);
  };
  const first = await run(await plan());
  assert.equal(first.snapshot.reasonCode, 'NETWORK_UNKNOWN');
  assert.equal(effects, 8);
  const pending = await plan();
  assert.equal(pending.code, 'IN_FLIGHT');
  assert.equal(pending.recovery?.length, 1, '拦截弹窗必须拿到对应的回执');
  const unknown = pending.recovery[0];
  const pendingReport = await episodes.readDirectorReport(locator);
  assert.match(pendingReport, /当前未解决的录音请求/);
  assert.ok(pendingReport.includes(unknown.requestId));
  assert.doesNotMatch(await episodes.readDirectorReport({ ...locator, range: [2, 2] }), /当前未解决|待核账/);
  assert.equal(unknown.state, 'unknown');
  assert.equal(unknown.segmentNumber, 1);
  assert.equal(unknown.firstPosition, 1);
  assert.equal(unknown.lastPosition, 1);
  assert.equal(unknown.downloadable, false);
  assert.equal(unknown.reason, 'NETWORK_UNKNOWN');
  assert.deepEqual((await plan('seg1')).recovery, pending.recovery);
  const resumed = await episodes.resumeProductionJob({ ...locator, jobId: first.snapshot.jobId });
  assert.deepEqual(resumed.plan.recovery, pending.recovery);
  assert.equal(vocalPosts, 1);

  failDownload = true;
  const second = await run(await plan('seg2'));
  assert.equal(second.snapshot.reasonCode, 'DOWNLOAD_FAILED');
  const both = await plan();
  assert.equal(both.recovery.length, 2);
  const received = both.recovery.find((item) => item.segment === 'seg2');
  assert.equal(received.downloadable, true);
  assert.equal(received.segmentNumber, 2);
  assert.equal(received.firstPosition, 2);
  assert.equal(received.lastPosition, 3);
  assert.equal(received.providerId, 'voice-2');
  assert.ok(!JSON.stringify(both.recovery).includes('https:'));
  assert.deepEqual((await plan('seg2')).recovery, [received]);
  const readReceived = async () =>
    (await episodes.get(workId, episodeId)).recovery.find((item) => item.requestId === received.requestId);
  db.exec("UPDATE preferences SET workspace_id = 'ws-other' WHERE id = 1");
  assert.equal((await readReceived()).downloadable, false);
  assert.match((await readReceived()).reason, /业务空间/);
  db.exec("UPDATE preferences SET workspace_id = 'ws-r2-test' WHERE id = 1");
  const later = Date.now() + 2 * 86400000;
  const clock = t.mock.method(Date, 'now', () => later);
  assert.equal((await readReceived()).downloadable, false);
  assert.match((await readReceived()).reason, /过期/);
  clock.mock.restore();
  failDownload = false;
  const downloaded = await episodes.recover({ ...locator, action: 'download', requestId: received.requestId });
  assert.deepEqual(downloaded.recovery, [unknown]);
  assert.equal(vocalPosts, 2);
  assert.deepEqual((await plan()).recovery, [unknown]);
  const closed = await episodes.recover({ ...locator, action: 'acknowledge', requestId: unknown.requestId });
  assert.deepEqual(closed.recovery, []);
  const remaining = await plan();
  assert.equal(remaining.ok, true);
  assert.equal(remaining.effects.newRequestCount, 0);
  assert.deepEqual(
    remaining.episode.recordSegments.map((s) => s.segmentId),
    ['seg1']
  );
  assert.deepEqual(
    remaining.episode.reuseSegments.map((s) => s.segmentId),
    ['seg2']
  );
  assert.equal(vocalPosts, 2, '关闭回执和预检不能自动付费重发');
  assert.equal((await run(remaining)).snapshot.state, 'succeeded');
  assert.equal(effects, 8);
  assert.equal(vocalPosts, 3);

  // 新返录结果未知时仍能使用旧录音，未核账前只拦截涉及该段的新付费录制。
  const previous = await episodes.get(workId, episodeId);
  const rerecord = await run(await plan('seg1', true));
  assert.equal(rerecord.snapshot.reasonCode, 'NETWORK_UNKNOWN');
  assert.equal((await plan('seg1', true)).recovery[0].segment, 'seg1');
  const reuse = await plan('seg1');
  assert.equal(reuse.mode, 'trial_reuse');
  episodes.cancelProductionJob({ ...locator, jobId: reuse.jobId });
  const remix = await plan();
  assert.equal(remix.mode, 'remix_only');
  assert.equal((await run(remix)).snapshot.state, 'succeeded');
  const final = await episodes.get(workId, episodeId);
  assert.equal(final.recovery.length, 1);
  assert.equal(final.mixes.length, previous.mixes.length + 1);
  assert.equal(vocalPosts, 4);
  assert.equal(effects, 8);
});

for (const [scenario, expectedState, stage, code, status = 200, body = null, label] of [
  ['首包等待 96 秒后完成', 'ready', null, null],
  ['建连失败', 'failed', 'connect', 'ENOTFOUND'],
  ['响应头前断连', 'unknown', 'headers', 'ECONNRESET'],
  ['响应体停顿', 'unknown', 'body', 'UND_ERR_BODY_TIMEOUT'],
  ['已收到响应头后断连', 'unknown', 'body', 'UND_ERR_SOCKET'],
  ['总期限耗尽', 'unknown', 'headers', 'POST_TIMEOUT'],
  ['回执异常', 'unknown', 'parse', 'HTTP_200_INVALID_SCHEMA', 200, null, 'HTTP 200 · 响应格式'],
  [
    '服务内部错误',
    'unknown',
    'parse',
    'HTTP_500_INTERNAL_ERROR',
    500,
    { request_id: 'req-3', code: 'InternalError', message: '敏感内容' },
    'HTTP 500 · 百炼内部错误',
  ],
  [
    '缺少输出',
    'unknown',
    'parse',
    'HTTP_200_MISSING_OUTPUT',
    200,
    { request_id: 'req-3' },
    'HTTP 200 · 未返回合成结果',
  ],
  [
    '未知服务码',
    'unknown',
    'parse',
    'HTTP_200_PROVIDER_ERROR',
    200,
    { request_id: 'req-3', code: '敏感内容' },
    'HTTP 200 · 百炼返回错误',
  ],
  [
    '结构异常保留请求号',
    'unknown',
    'parse',
    'HTTP_200_INVALID_SCHEMA',
    200,
    { request_id: 'req-3', output: '敏感内容' },
    'HTTP 200 · 响应格式',
  ],
  ['缺少请求号', 'unknown', 'parse', 'HTTP_200_MISSING_REQUEST_ID', 200, { output: {} }, 'HTTP 200 · 缺少百炼请求号'],
  ['下载失败', 'received', 'download', 'ECONNRESET'],
  ['保存失败', 'received', 'save', 'SAVE_FAILED'],
]) {
  it('A2 人声诊断 · ' + scenario, async (t) => {
    const deadline = new AbortController();
    const networkError = () => new Error('敏感内容不得入库', { cause: { code } });
    let attempts = 0;
    let now = Date.now();
    const transport = {
      async post(_config, _action, _body, signal, options) {
        attempts++;
        assert.equal(options.purpose, 'recording');
        if (code === 'POST_TIMEOUT') {
          now += 600_000;
          deadline.abort(new DOMException('Timeout', 'TimeoutError'));
          signal.throwIfAborted();
        }
        if (stage === 'connect' || stage === 'headers') throw networkError();
        now += stage === 'body' ? 1000 : 96_000;
        options.onHeaders();
        if (stage === 'body') {
          now += code === 'UND_ERR_SOCKET' ? 10 : 95_000;
          throw networkError();
        }
        now += 20;
        return {
          status,
          body:
            stage === 'parse'
              ? body
              : {
                  request_id: 'req-test',
                  output: {
                    finish_reason: 'stop',
                    audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/test.wav' },
                  },
                  usage: { duration: 1.5 },
                },
        };
      },
      async download() {
        now += 50;
        if (stage === 'download') throw networkError();
        return stage === 'save' ? Buffer.alloc(0) : makeWav();
      },
    };
    const { db, episodes, workId, episodeId } = await setupFixture(t, { transport });
    const locator = { workId, episodeId };
    const input = { ...locator, scope: 'trial', segmentId: 'seg1', baseScriptRev: 1 };
    const plan = await episodes.planProductionJob(input);
    assert.equal(plan.ok, true);
    now = Date.now();
    const start = now;
    t.mock.method(Date, 'now', () => now);
    const timeout = AbortSignal.timeout;
    t.mock.method(AbortSignal, 'timeout', (ms) => (ms === 600_000 ? deadline.signal : timeout(ms)));
    const confirmed = await episodes.confirmProductionJob({
      ...locator,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
    });
    assert.equal(confirmed.ok, true);
    const { snapshot } = await waitForSettled(episodes, plan.jobId);
    const row = db.prepare('SELECT * FROM requests WHERE segment_id=?').get('seg1');
    if (code === 'POST_TIMEOUT') {
      assert.equal(snapshot.reasonCode, 'POST_TIMEOUT');
      assert.match(snapshot.errorMessage, /600 秒.*待核账/);
    }
    assert.equal(row.state, expectedState);
    assert.equal(row.started_at, start);
    assert.equal(row.finished_at, now);
    assert.equal(row.failure_stage, stage);
    assert.equal(row.error_code, code);
    assert.equal(row.wait_ms, now - start - (row.download_ms ?? 0));
    assert.equal(row.headers_ms, ['connect', 'headers'].includes(stage) ? null : stage === 'body' ? 1000 : 96_000);
    assert.equal(row.download_ms, [null, 'download', 'save'].includes(stage) ? 50 : null);
    assert.equal(row.save_ms, !stage || stage === 'save' ? 0 : null);
    if (expectedState === 'unknown' || expectedState === 'received') {
      const blocked = await episodes.planProductionJob(input);
      assert.equal(blocked.recovery[0].requestId, row.id);
      assert.equal(blocked.recovery[0].startedAtMs, start);
      assert.ok(blocked.recovery[0].failureDetail.includes(label ?? code));
      if (stage === 'parse') {
        assert.equal(row.remote_receipt, 'INVALID_RESPONSE');
        assert.equal(blocked.recovery[0].providerId, body?.request_id ?? null);
        assert.doesNotMatch(JSON.stringify(row), /敏感内容/);
      }
      assert.equal(blocked.recovery[0].downloadable, expectedState === 'received');
      assert.equal(snapshot.state, 'failed');
    }
    const report = await episodes.readDirectorReport({ ...locator, segmentId: 'seg1' });
    assert.ok(report.includes('等待回执 ' + row.wait_ms + ' ms'));
    if (code) assert.ok(report.includes(label ?? code));
    if (stage === 'parse' && !body) {
      db.prepare("UPDATE requests SET error_code='INVALID_RESPONSE' WHERE id=?").run(row.id);
      const old = await episodes.planProductionJob(input);
      assert.match(old.recovery[0].failureDetail, /旧回执未记录/);
    }
    assert.doesNotMatch(report, /敏感内容|https?:|base64|audio_data/);
    assert.equal(attempts, 1);
  });
}

// 从隔离库剥离 v5 增量，保留测试准备阶段已写入的旧版试制录音和回执。
const restoreV4Schema = (db) => {
  db.exec(`
    DROP TRIGGER lock_recorded_engine;
    DROP TRIGGER keep_recorded_engine;
    DROP TRIGGER check_engine_change;
    DROP TRIGGER character_engine_update;
    DROP TRIGGER character_engine_insert;
    DROP TRIGGER voice_engine_fixed;
    DROP TRIGGER qwen_quote_engine;
    DROP TRIGGER qwen_run_engine;
    DROP TRIGGER qwen_dispatch_engine;
    DROP INDEX voices_identity;
    ALTER TABLE voices DROP COLUMN speech_engine;
    CREATE UNIQUE INDEX voices_identity ON voices(coalesce(workspace_id,''),model,remote_id,version);
    ALTER TABLE works DROP COLUMN speech_engine_locked;
    ALTER TABLE works DROP COLUMN speech_engine;
    PRAGMA user_version=4;`);
};

it('A2 既有 v2 未知请求迁移备份、重开，不把授权时间回填为请求时间', async (t) => {
  const transport = {
    async post() {
      throw new Error('disconnect');
    },
  };
  const { dir, db, episodes, workId, episodeId } = await setupFixture(t, { transport });
  const locator = { workId, episodeId };
  const plan = await episodes.planProductionJob({ ...locator, baseScriptRev: 1, scope: 'episode' });
  await episodes.confirmProductionJob({ ...locator, jobId: plan.jobId, approveCost: true, consentToUpload: true });
  await waitForSettled(episodes, plan.jobId);
  const previous = db.prepare("SELECT id,remote_receipt FROM requests WHERE state='unknown'").get();
  assert.ok(previous);
  for (const field of [
    'started_at',
    'finished_at',
    'failure_stage',
    'error_code',
    'wait_ms',
    'headers_ms',
    'download_ms',
    'save_ms',
  ]) {
    db.exec('ALTER TABLE requests DROP COLUMN ' + field);
  }
  restoreV4Schema(db);
  db.exec('PRAGMA user_version=2');
  closeDatabase();
  initializeDatabase(dir);
  const upgraded = getDatabase();
  const backup = readdirSync(path.join(dir, 'backups')).find((name) => name.startsWith('foleystage-v2-'));
  assert.ok(backup);
  const original = new DatabaseSync(path.join(dir, 'backups', backup), { readOnly: true });
  try {
    assert.equal(original.prepare('PRAGMA user_version').get().user_version, 2);
    assert.deepEqual(original.prepare("SELECT id,remote_receipt FROM requests WHERE state='unknown'").get(), previous);
  } finally {
    original.close();
  }
  assert.equal(upgraded.prepare('PRAGMA user_version').get().user_version, 6);
  const row = upgraded.prepare("SELECT * FROM requests WHERE state='unknown'").get();
  assert.equal(row.id, previous.id);
  assert.equal(row.started_at, null);
  assert.equal(row.finished_at, null);
  assert.equal(row.wait_ms, null);
  assert.equal(row.error_code, null);
  assert.equal(row.remote_receipt, previous.remote_receipt);
  const { readEpisodeDetailInternal } = require('../../dist/modules/episodes/snapshot.js');
  const { buildDirectorReport } = require('../../dist/modules/episodes/director-report.js');
  const detail = await readEpisodeDetailInternal(upgraded, workId, episodeId);
  assert.equal(detail.recovery[0].requestId, previous.id);
  assert.ok(detail.recovery[0].approvedAtMs);
  assert.equal(detail.recovery[0].startedAtMs, null);
  assert.equal(detail.recovery[0].failureDetail, null);
  assert.match(buildDirectorReport(upgraded, locator), /首次请求开始 未记录 · 结束 未记录/);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
  closeDatabase();
  initializeDatabase(dir);
  assert.equal(readdirSync(path.join(dir, 'backups')).length, 1);
  assert.equal(getDatabase().prepare("SELECT id FROM requests WHERE state='unknown'").get().id, previous.id);
});

it('P0 v3 升级替换派发保护，保留旧数据并可重开', async (t) => {
  const { db, dir, workId } = await setupFixture(t, { transport: {} });
  const guards = (database) =>
    database.prepare("SELECT name,sql FROM sqlite_schema WHERE name IN ('job_send','guard_send') ORDER BY name").all();
  const expected = guards(db);
  restoreV4Schema(db);
  db.exec(`DROP TRIGGER guard_send;
    DROP TRIGGER job_send;
    CREATE TRIGGER guard_send BEFORE UPDATE OF state ON requests BEGIN SELECT RAISE(ABORT,'old'); END;
    CREATE TRIGGER job_send BEFORE UPDATE OF state ON generation_jobs BEGIN SELECT RAISE(ABORT,'old'); END;
    PRAGMA user_version=3;`);
  closeDatabase();
  initializeDatabase(dir);
  assert.deepEqual(guards(getDatabase()), expected);
  assert.equal(getDatabase().prepare('SELECT id FROM works WHERE id=?').get(workId).id, workId);
  closeDatabase();
  initializeDatabase(dir);
  assert.equal(getDatabase().prepare('PRAGMA user_version').get().user_version, 6);
  assert.equal(readdirSync(path.join(dir, 'backups')).filter((n) => n.startsWith('foleystage-v3-')).length, 1);
});

const setupTimedProduction = async (
  t,
  { segmentCount, cueLabels, duration = 38_000, downloadTimes = [], afterPost, offset = 0 } = {}
) => {
  const posts = [];
  let now;
  const fixture = await setupFixture(t, {
    segmentCount,
    cueLabels,
    transport: {
      async post(_config, _action, body, signal, options) {
        posts.push({ at: now, vocal: !!body.input.references?.length });
        now += typeof duration === 'function' ? duration(posts.length) : duration;
        signal.throwIfAborted();
        options?.onHeaders?.();
        const failure = await afterPost?.(posts.length, fixture);
        if (failure) return failure;
        return {
          status: 200,
          body: {
            request_id: 'timed-' + posts.length,
            output: {
              finish_reason: 'stop',
              audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/timed.wav' },
            },
            usage: { duration: 1.5 },
          },
        };
      },
      async download() {
        now += downloadTimes[posts.length - 1] ?? 0;
        return makeWav();
      },
    },
  });
  const { episodes, workId, episodeId } = fixture;
  const locator = { workId, episodeId };
  const start = Date.now() + offset;
  now = start;
  t.mock.method(Date, 'now', () => now);
  const plan = await episodes.planProductionJob({ ...locator, baseScriptRev: 1, scope: 'episode' });
  assert.equal(plan.ok, true);
  const confirm = (jobId) =>
    episodes.confirmProductionJob({ ...locator, jobId, approveCost: true, consentToUpload: true });
  const run = async (jobId) => {
    const result = await confirm(jobId);
    assert.equal(result.ok, true, result.message);
    return (await waitForSettled(episodes, jobId)).snapshot;
  };
  const resume = () => episodes.resumeProductionJob({ ...locator, jobId: plan.jobId });
  return { ...fixture, start, posts, locator, plan, confirm, run, resume, advance: (ms) => (now += ms) };
};

it('P0 23 段一次确认，第 9 段跨期、第 15 段 186.898 秒收到响应头、197.077 秒完成，全部保存并混音', async (t) => {
  // 现场只记录了两个时间点。把差值放在模拟下载中，不推断真实下载和落盘耗时。
  const downloadTimes = Array(23).fill(300);
  downloadTimes[14] = 197_077 - 186_898;
  const { db, plan, run, start, posts } = await setupTimedProduction(t, {
    segmentCount: 23,
    // 使 SQLite 的真实时钟也晚于模拟的报价截止时间。
    offset: -700_000,
    duration: (n) => ({ 1: 90_800, 2: 74_100, 3: 132_100, 9: 99_300, 15: 186_898 })[n] ?? 54_000,
    downloadTimes,
  });
  const deadlines = [];
  const timeout = AbortSignal.timeout;
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return timeout(ms);
  });
  const final = await run(plan.jobId);
  assert.equal(deadlines.filter((ms) => ms === 600_000).length, 23);
  assert.equal(final.state, 'succeeded', final.errorMessage);
  assert.equal(final.recordedCount, 23);
  assert.ok(final.mixRev);
  assert.equal(posts.length, 23);
  assert.ok(posts[8].at < plan.expiresAtMs && posts[9].at > plan.expiresAtMs);
  const rows = db.prepare('SELECT * FROM requests ORDER BY ordinal').all();
  assert.equal(rows.length, 23);
  assert.ok(rows.every((r) => r.state === 'ready'));
  assert.equal(rows[14].headers_ms, 186_898);
  assert.equal(rows[14].finished_at - rows[14].started_at, 197_077);
  const quotes = db.prepare('SELECT approved_at,expires_at FROM quotes').all();
  assert.equal(quotes.length, 1);
  assert.equal(quotes[0].approved_at, start);
  assert.equal(quotes[0].expires_at, plan.expiresAtMs);
});

it('P0 第 3 段异常回执保留请求号，取消未发送段，续作零自动重发', async (t) => {
  const { db, plan, run, posts, resume } = await setupTimedProduction(t, {
    segmentCount: 23,
    duration: (n) => [90_800, 74_100, 38_600][n - 1],
    afterPost: (n) => (n === 3 ? { status: 200, body: { request_id: 'req-third', output: 'invalid' } } : undefined),
  });
  const result = await run(plan.jobId);
  assert.equal(result.state, 'failed');
  assert.match(result.errorMessage, /已保留 2 段录音.*HTTP 200.*待核账.*后续 20 段未发送/);
  const rows = db.prepare('SELECT * FROM requests ORDER BY ordinal').all();
  assert.equal(rows.filter((r) => r.state === 'ready').length, 2);
  assert.equal(rows[2].state, 'unknown');
  assert.equal(rows[2].provider_request_id, 'req-third');
  assert.equal(rows[2].error_code, 'HTTP_200_INVALID_SCHEMA');
  assert.ok(rows.slice(3).every((r) => r.state === 'cancelled' && r.started_at === null));
  await resume();
  assert.equal(posts.length, 3);
});

it('P0 跨期后主动停止，续作需重新确认且只发缺段', async (t) => {
  const { plan, db, run, posts, advance, resume, episodes, locator } = await setupTimedProduction(t, {
    afterPost: (n) => {
      if (n === 1) assert.equal(episodes.stopProductionJob({ ...locator, jobId: plan.jobId }), true);
    },
  });
  advance(580_000);
  const stopped = await run(plan.jobId);
  assert.equal(stopped.state, 'stopped');
  assert.equal(stopped.recordedCount, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM requests WHERE state='cancelled'").get().n, 1);
  const renewed = await resume();
  assert.equal(renewed.action, 'replan_required');
  assert.equal(renewed.plan.episode.reuseSegments.length, 1);
  assert.equal(episodes.cancelProductionJob({ ...locator, jobId: renewed.plan.jobId }), true);
  const again = await resume();
  const denied = await episodes.confirmProductionJob({
    ...locator,
    jobId: again.plan.jobId,
    approveCost: false,
    consentToUpload: false,
  });
  assert.equal(denied.code, 'CONSENT_REQUIRED');
  assert.equal(posts.length, 1);
  const final = await run(again.plan.jobId);
  assert.equal(final.state, 'succeeded');
  assert.equal(final.recordedCount, 1);
  assert.equal(final.reusedCount, 1);
  assert.equal(posts.length, 2);
});

it('任务中心取消已停止的配音后不再提示续作，已录片段可复用', async (t) => {
  const { plan, db, run, posts, episodes, locator } = await setupTimedProduction(t, {
    afterPost: (n) => {
      if (n === 1) episodes.stopProductionJob({ ...locator, jobId: plan.jobId });
    },
  });
  assert.equal((await run(plan.jobId)).state, 'stopped');
  const active = () => episodes.getActiveProductionJob(locator.workId, locator.episodeId);
  assert.equal(active()?.jobId, plan.jobId);
  db.prepare("INSERT INTO studio_tasks(id,work_id,episode_id,status,snapshot_json) VALUES(?,?,?,'cancelled','{}')").run(
    plan.jobId,
    locator.workId,
    locator.episodeId
  );
  assert.equal(active(), null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM requests WHERE state='ready'").get().n, 1);
  assert.equal(posts.length, 1);
});

it('P0 确认前到期必须重新报价，零请求', async (t) => {
  const { plan, posts, confirm, advance } = await setupTimedProduction(t);
  advance(600_000);
  assert.equal((await confirm(plan.jobId)).code, 'QUOTE_EXPIRED');
  assert.equal(posts.length, 0);
});

it('P0 已确认的两项音效跨期，可继续同一制作范围，未重新签发子报价', async (t) => {
  const { plan, run, advance, posts, db } = await setupTimedProduction(t, {
    cueLabels: [
      { label: '清脆的敲门声', lineId: 'L1' },
      { label: '远处的雷声', lineId: 'L2' },
    ],
    offset: -700_000,
  });
  advance(270_000);
  const final = await run(plan.jobId);
  assert.equal(final.state, 'succeeded', final.errorMessage);
  assert.deepEqual(
    posts.map((p) => p.vocal),
    [false, false, true, true]
  );
  const jobs = db.prepare("SELECT approved_at FROM generation_jobs WHERE kind='sfx'").all();
  assert.equal(jobs.length, 2);
  assert.ok(jobs.every((j) => j.approved_at === posts[0].at));
});

for (const change of ['换音色', '改词', '切换业务空间', '撤销参考音授权']) {
  it('P0 已确认后' + change + '，跨期前后均不得继续发送', async (t) => {
    const { plan, run, advance, posts, db } = await setupTimedProduction(t, {
      afterPost: async (n, { works, workId, episodeId, settings, linId, vAlt }) => {
        if (n !== 1) return;
        const locator = { workId, episodeId };
        if (change === '换音色') {
          await works.bindCharacterVoice({ workId: locator.workId, characterId: linId, voiceId: vAlt.voiceId });
        } else if (change === '改词') {
          const {
            readEpisodeDetailInternal,
            insertPublishedScriptInTx,
          } = require('../../dist/modules/episodes/snapshot.js');
          const detail = await readEpisodeDetailInternal(db, locator.workId, locator.episodeId);
          detail.lines[1].body = '你说他几点回来？';
          detail.lines[1].sources[0].relation = 'adapt';
          transaction(db, () =>
            insertPublishedScriptInTx(db, {
              ...locator,
              ...detail,
              sourceRev: 1,
              bookRev: 0,
              mode: 'script',
            })
          );
        } else if (change === '切换业务空间') {
          await settings.apply({
            type: 'saveSpeech',
            draft: { workspaceId: 'ws-changed', apiKey: 'sk-r2-test', proxyMode: 'direct', customProxyUrl: '' },
          });
        } else {
          db.prepare('UPDATE voice_refs SET revoked_at=? WHERE voice_id=?').run(
            Date.now(),
            db.prepare('SELECT voice_id FROM characters WHERE work_id=? AND id=?').get(workId, linId).voice_id
          );
        }
      },
    });
    advance(580_000);
    const rejected = await run(plan.jobId);
    assert.equal(rejected.state, 'scope_changed', rejected.errorMessage);
    assert.equal(posts.length, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM requests WHERE state='ready'").get().n, 1);
    assert.equal(db.prepare("SELECT count(*) AS n FROM requests WHERE state='unknown'").get().n, 0);
  });
}

it('A3 音效报价已过期时，确认整集不会替用户生成新的音效报价', async (t) => {
  const { db, posts, advance, confirm, plan } = await setupTimedProduction(t, {
    cueLabels: [{ label: '雨夜钟声', lineId: 'L1' }],
  });
  advance(300_000);
  const rejected = await confirm(plan.jobId);
  assert.equal(rejected.code, 'QUOTE_EXPIRED');
  assert.equal(posts.length, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM generation_jobs WHERE kind='sfx'").get().n, 1);
});

it('P0 音效完成后人声跨期，保留原报价时间和音效', async (t) => {
  const { db, posts, plan, run, advance } = await setupTimedProduction(t, {
    cueLabels: [{ label: '窗外雨声', lineId: 'L1' }],
    duration: 160_000,
    segmentCount: 4,
  });
  advance(150_000);
  const final = await run(plan.jobId);
  assert.equal(final.state, 'succeeded', final.errorMessage);
  assert.deepEqual(
    posts.map((p) => p.vocal),
    [false, true, true, true, true]
  );
  assert.equal(db.prepare('SELECT expires_at FROM quotes').get().expires_at, plan.expiresAtMs);
});

for (const interrupted of [false, true]) {
  it(interrupted ? 'A4 首段未知后核账续作，保留八个音效' : 'A4 首次整集、更换 BGM、改一句与旧版回听', async (t) => {
    let voices = 0;
    let effects = 0;
    const { db, root, episodes, workId, episodeId } = await setupFixture(t, {
      segmentCount: 19,
      cueLabels: Array.from({ length: 8 }, (_, i) => ({ label: '第' + i + '声敲门', lineId: 'L' + (i + 1) })),
      transport: {
        async post(_config, _action, body, _signal, options) {
          const vocal = !!body.input.references?.length;
          const id = vocal ? 'vocal-' + ++voices : 'effect-' + ++effects;
          if (interrupted && id === 'vocal-1') throw new Error('ECONNRESET');
          options?.onHeaders?.();
          return {
            status: 200,
            body: {
              request_id: id,
              output: {
                finish_reason: 'stop',
                audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/' + id + '.wav' },
              },
              usage: { duration: 1.5 },
            },
          };
        },
        async download() {
          // 每个素材使用独立声波，避免相同 WAV 被本地内容去重。
          return makeWav(1.5, 320 + 10 * (effects + voices));
        },
      },
    });
    const locator = { workId, episodeId };
    const get = () => episodes.get(workId, episodeId);
    const changeBgm = async (freq) => {
      const id = 'bgm-' + freq;
      const asset = await storeAudio(db, root, 'library/bgm', makeWav(1.5, freq), 'wav');
      db.prepare(
        `INSERT INTO library_items(id, kind, source, name, group_name, keywords, loop, duration_ms, file_name, format, size_label, asset_id, added_at)
         VALUES (?, 'bgm', 'local', ?, '悬疑', '[]', 1, 1500, ?, 'WAV', '72 KB', ?, 101)`
      ).run(id, id, id + '.wav', asset);
      const detail = await get();
      const cueId = detail.soundCues.find((cue) => cue.kind === 'bgm')?.id;
      const saved = await episodes.saveSoundCue({
        ...locator,
        baseScriptRev: detail.episode.scriptRev,
        cueId,
        kind: 'bgm',
        libraryItemId: id,
        startLineId: 'L1',
        endLineId: 'L20',
        anchorKind: 'start',
        playMode: 'loop',
        gainDb: -12,
        fadeInMs: 200,
        fadeOutMs: 400,
      });
      assert.equal(saved.detail.soundCues.filter((cue) => cue.kind === 'bgm').length, 1);
    };
    const plan = async () =>
      episodes.planProductionJob({
        ...locator,
        scope: 'episode',
        baseScriptRev: (await get()).episode.scriptRev,
      });
    const run = async (proposal, paid = true) => {
      assert.equal(proposal.ok, true, proposal.message);
      const { jobId } = proposal;
      const result = await episodes.confirmProductionJob({
        ...locator,
        jobId,
        approveCost: paid,
        consentToUpload: paid,
      });
      assert.equal(result.ok, true, result.message);
      return (await waitForSettled(episodes, jobId)).snapshot;
    };
    const report = (mixRev) => episodes.readDirectorReport({ ...locator, mixRev });
    const audio = (mixRev) => episodes.readMixAudio({ ...locator, mixRev });
    const requests = (rev) =>
      db
        .prepare('SELECT request_id FROM mix_items WHERE mix_rev=? ORDER BY slot')
        .all(rev)
        .map((r) => r.request_id);
    const measure = async (label, rev, recorded, generated) => {
      const start = [voices, effects];
      const proposal = await plan();
      assert.equal(proposal.ok, true, proposal.message);
      assert.equal(proposal.episode.recordSegments.length, recorded);
      assert.equal(proposal.effects.newRequestCount, generated);
      const snap = await run(proposal, recorded > 0);
      assert.equal(snap.state, 'succeeded', snap.errorMessage);
      assert.equal(snap.mixRev, rev);
      assert.deepEqual([voices - start[0], effects - start[1]], [recorded, generated]);
      const text = await report(rev);
      assert.ok(text.includes('新录 ' + recorded + ' 段 · 复用 ' + (19 - recorded) + ' 段'));
      const timing = text.match(/本地混音 (\d+) ms · 本次确认至可播放 (\d+) ms/);
      assert.ok(timing && Number(timing[1]) <= Number(timing[2]));
      assert.equal(text.match(/等待回执 \d+ ms（含响应头等待 \d+ ms） · 下载 \d+ ms · 保存 \d+ ms/g)?.length, 19);
      assert.ok((await audio(rev)).byteLength > 44);
      t.diagnostic(label + ' · 人声 ' + recorded + ' · 音效 ' + generated + ' · ' + timing[0]);
    };

    await changeBgm(180);
    if (interrupted) {
      const failed = await run(await plan());
      assert.equal(failed.reasonCode, 'NETWORK_UNKNOWN');
      const blocked = await plan();
      assert.equal(blocked.code, 'IN_FLIGHT');
      const ids = async () =>
        (await get()).soundCues.filter((cue) => cue.kind === 'sfx').map((cue) => cue.libraryItemId);
      const before = await ids();
      assert.equal(before.length, 8);
      assert.ok(before.every(Boolean));
      assert.equal(new Set(before).size, 8);
      await episodes.recover({ ...locator, action: 'acknowledge', requestId: blocked.recovery[0].requestId });
      assert.deepEqual([voices, effects], [1, 8]);
      await measure('核账续作', 1, 19, 0);
      assert.deepEqual(await ids(), before);
      return;
    }

    await measure('首次整集', 1, 19, 8);
    const original = await audio(1);
    const firstReport = await report(1);
    await changeBgm(240);
    await measure('只换配乐', 2, 0, 0);
    assert.deepEqual(requests(2), requests(1));
    assert.notDeepEqual(await audio(2), original);

    const { readEpisodeDetailInternal, insertPublishedScriptInTx } = require('../../dist/modules/episodes/snapshot.js');
    const detail = await readEpisodeDetailInternal(db, workId, episodeId);
    detail.lines[1].body = '你说他几点回来？';
    detail.lines[1].sources[0].relation = 'adapt';
    transaction(db, () =>
      insertPublishedScriptInTx(db, {
        ...locator,
        ...detail,
        sourceRev: 1,
        bookRev: 0,
        mode: 'script',
      })
    );
    const changed = await get();
    assert.deepEqual(
      changed.speakerReview.lines.filter((r) => !r.confirmed).map((r) => r.lineId),
      ['L2']
    );
    assert.equal((await plan()).firstIssueLineId, 'L2');
    await episodes.reviewSpeakers({ ...locator, baseScriptRev: changed.episode.scriptRev, action: 'confirm' });
    await measure('改一句', 3, 1, 0);
    const second = requests(2);
    assert.deepEqual(
      requests(3).flatMap((id, i) => (id === second[i] ? [] : [i + 1])),
      [2]
    );
    assert.deepEqual(await audio(1), original);
    assert.equal(await report(1), firstReport);
    db.exec("UPDATE production_runs SET manifest_json=json_remove(manifest_json, '$.result') WHERE mode='remix_only'");
    assert.doesNotMatch(await report(2), /本次确认至可播放/);
    assert.equal(await report(1), firstReport);
  });
}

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

// 只用隔离库与内存传输替身，完成先后由测试控制。
const startEffectReplay = async (t, width, count = 4) => {
  const gate = Array.from({ length: count }, () => Promise.withResolvers());
  const sent = [];
  const vocals = [];
  const downloaded = [];
  let inFlight = 0,
    peak = 0,
    fail = false;
  const success = (id) => ({
    status: 200,
    body: {
      request_id: id,
      output: {
        finish_reason: 'stop',
        audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/' + id + '.wav' },
      },
      usage: { duration: 1.5 },
    },
  });
  const transport = {
    async post(_config, _action, body) {
      if (body.input.references?.length) {
        vocals.push(body.input);
        return success('vocal-' + vocals.length);
      }
      const i = sent.length;
      sent.push(body.input);
      peak = Math.max(peak, ++inFlight);
      try {
        const result = await gate[i].promise;
        if (result === 'unknown') throw new Error('offline interruption');
        if (result === 'limit') return { status: 429, body: { code: 'Throttling', message: 'rate limited' } };
        return success('effect-' + i);
      } finally {
        inFlight--;
      }
    },
    async download(url) {
      if (fail) {
        fail = false;
        throw new Error('offline download');
      }
      downloaded.push(String(url));
      return makeWav(1.5, 350 + downloaded.length * 20);
    },
  };
  const cueLabels = Array.from({ length: count }, (_, i) => ({ label: '第' + (i + 1) + '种敲门声', lineId: 'L1' }));
  cueLabels.push({ ...cueLabels[0], lineId: 'L2' });
  const fixture = await setupFixture(t, { cueLabels, transport, effectConcurrency: width });
  const { episodes, workId, episodeId } = fixture;
  const plan = await episodes.planProductionJob({ workId, episodeId, scope: 'episode', baseScriptRev: 1 });
  assert.equal(plan.ok, true, plan.message);
  assert.equal(plan.effects.newRequestCount, count);
  const locator = { workId, episodeId, jobId: plan.jobId };
  const done = waitForSettled(episodes, plan.jobId);
  const ok = await episodes.confirmProductionJob({ ...locator, approveCost: true, consentToUpload: true });
  assert.equal(ok.ok, true, ok.message);
  const wait = async (predicate) => {
    for (let i = 0; i < 400; i++) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.fail(JSON.stringify(episodes.getProductionJob(plan.jobId)));
  };
  const release = (i, value) => gate[i].resolve(value);
  await wait(() => sent.length === width);
  return {
    ...fixture,
    failNextDownload: () => {
      fail = true;
    },
    done,
    locator,
    sent,
    vocals,
    release,
    wait,
    peak: () => peak,
    snapshot: () => episodes.getProductionJob(plan.jobId),
  };
};

it('B1.3 两路音效乱序入库、同音效只生成一次，挂接按原顺序且人声最后发送', async (t) => {
  const f = await startEffectReplay(t, 2);
  f.release(1);
  await f.wait(() => f.sent.length === 3);
  assert.equal(f.snapshot().effects[1].state, 'ready');
  assert.equal(f.snapshot().currentScriptRev, 1);
  assert.equal(f.vocals.length, 0);
  f.release(0);
  await f.wait(() => f.sent.length === 4);
  assert.deepEqual(
    f.snapshot().effects.map((x) => x.state),
    ['attached', 'attached', 'sending', 'sending']
  );
  f.release(3);
  f.release(2);
  const { snapshot, detail } = await f.done;
  assert.equal(snapshot.state, 'succeeded', snapshot.errorMessage);
  assert.equal(f.peak(), 2);
  assert.equal(f.sent.length, 4);
  assert.equal(f.vocals.length, 2);
  assert.equal(detail.episode.scriptRev, 6);
  assert.equal(
    detail.soundCues.find((c) => c.id === 'cue-1').libraryItemId,
    detail.soundCues.find((c) => c.id === 'cue-5').libraryItemId
  );
  assert.ok(detail.soundCues.every((c) => c.decision === 'matched'));
});

for (const reason of ['limit', 'stop', 'unknown', 'edit', 'download']) {
  it('B1.3 在途收尾不发人声 · ' + reason, async (t) => {
    const f = await startEffectReplay(t, 2);
    const { episodes, locator, db } = f;
    if (reason === 'stop') assert.equal(episodes.stopProductionJob(locator), true);
    if (reason === 'edit') {
      await episodes.updateLine({
        workId: f.workId,
        episodeId: f.episodeId,
        baseScriptRev: 1,
        lineId: 'L3',
        direction: '改为转身后压低声音',
      });
    }
    if (reason === 'download') {
      // 保持首条回执可续传，第二条正常入库。
      f.failNextDownload();
    }
    f.release(0, reason);
    await f.wait(() => !['sending', 'planned'].includes(f.snapshot().effects[0].state));
    assert.equal(f.snapshot().state, 'running_sfx');
    f.release(1, reason === 'unknown' ? 'unknown' : 'ok');
    const { snapshot } = await f.done;
    assert.equal(f.sent.length, 2);
    assert.equal(f.vocals.length, 0);
    assert.equal(
      snapshot.state,
      reason === 'stop' ? 'stopped' : reason === 'edit' ? 'scope_changed' : 'failed',
      snapshot.errorMessage
    );
    assert.deepEqual(
      snapshot.effects.slice(2).map((e) => e.state),
      ['cancelled', 'cancelled']
    );
    if (reason === 'unknown') {
      assert.deepEqual(
        snapshot.effects.slice(0, 2).map((e) => e.state),
        ['unknown', 'unknown']
      );
      for (const item of snapshot.effects.slice(0, 2)) assert.ok(snapshot.errorMessage.includes(item.generationJobId));
      const next = await episodes.resumeProductionJob(locator);
      assert.equal(next.plan.effects.retryRequestCount, 2);
      assert.equal(f.sent.length, 2);
      closeDatabase();
      initializeDatabase(f.dir);
      const reopened = getDatabase();
      assert.equal(reopened.prepare("SELECT count(*) AS n FROM generation_jobs WHERE state='unknown'").get().n, 2);
      assert.equal(
        reopened.prepare("SELECT count(*) AS n FROM production_run_effects WHERE state='unknown'").get().n,
        2
      );
      return;
    }
    if (reason === 'limit') assert.equal(snapshot.effects[0].state, 'failed');
    if (reason === 'download') assert.equal(snapshot.effects[0].state, 'received');
    if (reason === 'edit') {
      assert.equal(db.prepare('SELECT script_rev FROM episodes WHERE id=?').get(f.episodeId).script_rev, 2);
      assert.ok(snapshot.effects.slice(0, 2).every((e) => e.state === 'ready' && e.libraryItemId));
    } else assert.equal(snapshot.effects[1].state, 'attached');
  });
}

it('B1.3 八项音效按相同延迟回放，比较串行和两路的耗时、限流与新增请求', async (t) => {
  const prompts = [];
  for (const width of [1, 2]) {
    const f = await startEffectReplay(t, width, 8);
    const start = performance.now();
    // 每次在途等待 50 ms，统计挂接全部完成的本地墙钟，不用机器耗时作通过条件。
    const waits = [];
    for (let i = 0; i < 8; i++) {
      await f.wait(() => f.sent.length > i);
      waits.push(
        new Promise((resolve) =>
          setTimeout(() => {
            f.release(i);
            resolve();
          }, 50)
        )
      );
    }
    await Promise.all(waits);
    await f.wait(() => f.snapshot().doneEffects === 8);
    const elapsed = performance.now() - start;
    assert.equal((await f.done).snapshot.state, 'succeeded');
    assert.equal(f.peak(), width);
    assert.equal(f.sent.length, 8);
    prompts.push(f.sent.map((input) => input.text_prompt));
    t.diagnostic(width + ' 路 · ' + (elapsed / 1000).toFixed(3) + ' 秒 · 音效新增 ' + f.sent.length + ' · 限流 0');
  }
  assert.deepEqual(prompts[1], prompts[0]);
});

it('B1.3 双路已发出时退出，重启隔离快照保留两笔未知且不自动重发', async (t) => {
  const f = await startEffectReplay(t, 2);
  const copy = mkdtempSync(path.join(f.dir, 'power-loss-'));
  f.db.prepare('VACUUM INTO ?').run(path.join(copy, 'foleystage.sqlite'));
  f.episodes.stopProductionJob(f.locator);
  f.release(0);
  f.release(1);
  await f.done;
  closeDatabase();
  initializeDatabase(copy);
  const db = getDatabase();
  assert.equal(db.prepare('SELECT state FROM production_runs WHERE id=?').get(f.locator.jobId).state, 'paused');
  const rows = db
    .prepare(
      'SELECT e.state AS effect,g.state AS job FROM production_run_effects e JOIN generation_jobs g ON g.id=e.generation_job_id WHERE e.run_id=? ORDER BY e.ordinal'
    )
    .all(f.locator.jobId);
  assert.deepEqual(
    rows.map((r) => [r.effect, r.job]),
    [
      ['unknown', 'unknown'],
      ['unknown', 'unknown'],
      ['planned', 'planned'],
      ['planned', 'planned'],
    ]
  );
  assert.equal(f.sent.length, 2);
  assert.equal(f.vocals.length, 0);
});

it('B1.3 回放八次历史挂接间隔，挂接顺序保持不变', async (t) => {
  const { runEffectQueue } = require('../../dist/modules/production/effect-queue.js');
  const intervals = [30900, 15600, 23700, 17000, 34200, 37500, 17100, 18600];
  for (const width of [1, 2]) {
    let now = 0;
    const inFlight = [],
      attached = [];
    const effects = intervals.map((duration, index) => ({ duration, index, state: 'planned' }));
    const complete = runEffectQueue(
      effects,
      width,
      () => true,
      async (effect) => {
        const gate = Promise.withResolvers();
        inFlight.push({ at: now + effect.duration, finish: gate.resolve });
        await gate.promise;
        effect.libraryItemId = 'sample-' + effect.index;
      },
      async (effect) => {
        attached.push(effect.index);
      }
    );
    while (inFlight.length) {
      inFlight.sort((a, b) => a.at - b.at);
      const item = inFlight.shift();
      now = item.at;
      item.finish();
      await new Promise((resolve) => setImmediate(resolve));
    }
    await complete;
    assert.deepEqual(attached, [0, 1, 2, 3, 4, 5, 6, 7]);
    assert.equal(now, width === 1 ? 194600 : 104000);
    t.diagnostic('历史间隔回放 · ' + width + ' 路 · ' + now / 1000 + ' 秒');
  }
});

it('B1.4 只统计当前报价的新录人声，末段下载不计重叠，下一段等待限制上限', async (t) => {
  const f = await setupTimedProduction(t, { segmentCount: 3, duration: 1000, downloadTimes: [250, 2000, 750] });
  const done = await f.run(f.plan.jobId);
  assert.equal(done.state, 'succeeded', done.errorMessage);
  const report = await f.episodes.readDirectorReport({ ...f.locator, mixRev: done.mixRev });
  assert.match(report, /本次新录人声请求共 6000 ms · 下载 3000 ms（50.0%）/u);
  assert.match(report, /最多可重叠 1250 ms/u);
  assert.deepEqual(
    f.posts.map((p) => p.at - f.start),
    [0, 1250, 4250]
  );
  const partial = await f.episodes.readDirectorReport({ ...f.locator, mixRev: done.mixRev, segmentId: 'seg1' });
  assert.ok(!partial.includes('最多可重叠'));
});

it('B2 只读旁白对照使用第二个真实槽位，合并保留映射、停顿、转折和收尾对白', async (t) => {
  const narration = [
    ['林夏', '你听。', '截住脚步，轻轻提醒'],
    ['旁白', '灯还亮着。', '像在说一件很平常的小事'],
    ['旁白', '桌上的茶也还热着。', '顺着灯光讲到茶杯，语气松一些'],
    ['旁白', '可敲门声，是从屋里传来的。', '停半拍，重音落在屋里'],
    ['林夏', '谁在里面？', '抢着追问，声音轻一点'],
  ];
  const sent = [];
  const { db, episodes, workId, episodeId } = await setupFixture(t, {
    narration,
    transport: {
      async post(_config, _action, body) {
        sent.push(body.input);
        return {
          status: 200,
          body: {
            request_id: 'narration',
            output: {
              finish_reason: 'stop',
              audio: { url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sample.wav' },
            },
            usage: { duration: 3 },
          },
        };
      },
      async download() {
        return makeWav(3);
      },
    },
  });
  const locator = { workId, episodeId };
  const single = { ...locator, segmentId: 'seg1', narrationTurn: 4 };
  assert.match(await episodes.readDirectorReport(single), /没有该段的编译快照/);
  await assert.rejects(episodes.readDirectorReport({ ...locator, narrationTurn: 4 }), /单个连录段/);
  await assert.rejects(episodes.readDirectorReport({ ...single, narrationTurn: 6 }), /本段内/);
  const plan = await episodes.planProductionJob({ ...locator, scope: 'episode', baseScriptRev: 1 });
  assert.equal(plan.ok, true, plan.message);
  const confirmed = await episodes.confirmProductionJob({
    ...locator,
    jobId: plan.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.ok(confirmed.ok);
  const { snapshot } = await waitForSettled(episodes, plan.jobId);
  assert.equal(snapshot.state, 'succeeded', snapshot.errorMessage);
  const read = () => db.prepare('SELECT compiled_input_json,input_hash FROM requests').all();
  const before = read();
  const input = { ...locator, mixRev: 1, range: [1, 1], narrationTurn: 4 };
  const report = await episodes.readDirectorReport(input);
  const [a, b1, b2, b3] = [...report.matchAll(/~~~text\n([\s\S]*?)\n~~~/gu)].map((m) => m[1]);
  assert.equal(a, sent[0].text_prompt);
  assert.match(report, /第 2–3 句 · @voice2 · L2 → L3/u);
  assert.equal(b1, a.replace(narration[2][2], '顺着上句接着讲'));
  assert.equal(b2, b1.replace('”\n\n【旁白 · 演法：顺着上句接着讲】\n@voice2 说：“', ''));
  assert.ok(b3 && b3.indexOf('表演转折：敲门打断对话') > b3.indexOf(narration[2][1]));
  for (const variant of [a, b1, b2, b3]) {
    const scripts = [...variant.matchAll(/@voice(\d+) 说：“(.*?)”/gu)];
    assert.equal(scripts.map((m) => m[2]).join(''), narration.map((l) => l[1]).join(''));
    assert.deepEqual(
      scripts.map((m) => m[1]),
      [a, b1].includes(variant) ? ['1', '2', '2', '2', '1'] : ['1', '2', '2', '1']
    );
    assert.equal(variant.split('表演转折：敲门打断对话').length, 2);
    assert.ok(variant.endsWith('【林夏 · 演法：抢着追问，声音轻一点】\n@voice1 说：“谁在里面？”'));
  }
  assert.ok((await episodes.readDirectorReport(single)).includes(b2));
  assert.ok(!(await episodes.readDirectorReport(locator)).includes('旁白演法对照'));
  const { compareNarrationPrompts } = require('../../dist/modules/production/index.js');
  const { lines } = await episodes.get(workId, episodeId);
  const slots = new Map(lines.map((l) => [l.id, l.characterId === 'narrator' ? 2 : 1]));
  const compare = (ls, protect = new Set()) => compareNarrationPrompts(a, ls, slots, 4, '敲门打断对话', protect);
  for (const patch of [
    { gapAfterMs: 500 },
    { manualFields: ['direction'] },
    { listeners: ['lin'] },
    { triggers: [{ kind: 'event' }] },
    { characterId: 'other' },
    { sceneId: 'other' },
    { body: '变更' },
  ]) {
    assert.equal(compare(lines.map((l, i) => (i === 2 ? { ...l, ...patch } : l))), null);
  }
  assert.equal(compare(lines, new Set(['L3'])), null);
  slots.set('L3', 1);
  assert.equal(compare(lines), null);
  assert.equal(sent.length, 1);
  assert.deepEqual(read(), before);
});

it('P1 试制首段成功即锁定。v4 迁移保留千问选角、回执和录音，重启不可解锁', async (t) => {
  const { db, dir, episodes, workId, episodeId, run, works } = await setupTimedProduction(t);
  const trial = await episodes.planProductionJob({
    workId,
    episodeId,
    baseScriptRev: 1,
    scope: 'trial',
    segmentId: 'seg1',
  });
  assert.equal(trial.ok, true);
  assert.equal((await works.get(workId)).speechEngineLocked, false);
  assert.equal((await run(trial.jobId)).state, 'succeeded');
  assert.equal((await works.get(workId)).speechEngineLocked, true);
  const original = db.prepare('SELECT request_id,asset_id FROM recordings').get();
  assert.ok(original);
  restoreV4Schema(db);
  closeDatabase();
  initializeDatabase(dir);
  const upgraded = getDatabase();
  const row = upgraded.prepare('SELECT speech_engine,speech_engine_locked FROM works WHERE id=?').get(workId);
  assert.equal(row.speech_engine, 'qwen');
  assert.equal(row.speech_engine_locked, 1);
  assert.equal(upgraded.prepare("SELECT count(*) n FROM voices WHERE speech_engine<>'qwen'").get().n, 0);
  assert.deepEqual(upgraded.prepare('SELECT request_id,asset_id FROM recordings').get(), original);
  assert.throws(() => upgraded.prepare('UPDATE works SET speech_engine_locked=0 WHERE id=?').run(workId), /首段录音/);
  upgraded.prepare('UPDATE characters SET voice_id=NULL WHERE work_id=?').run(workId);
  assert.throws(() => upgraded.prepare("UPDATE works SET speech_engine='ark' WHERE id=?").run(workId), /首段录音/);
  assert.equal(readdirSync(path.join(dir, 'backups')).filter((n) => n.startsWith('foleystage-v4-')).length, 1);
  assert.deepEqual(upgraded.prepare('PRAGMA foreign_key_check').all(), []);
});

it('P1 v4 迁移中途失败回滚，原版仍可读取', async (t) => {
  const { db, dir, workId } = await setupFixture(t, { transport: {} });
  restoreV4Schema(db);
  db.exec('CREATE TRIGGER lock_recorded_engine AFTER UPDATE ON works BEGIN SELECT 1; END;');
  closeDatabase();
  assert.throws(() => initializeDatabase(dir), /lock_recorded_engine/);
  const original = new DatabaseSync(path.join(dir, 'foleystage.sqlite'), { readOnly: true });
  try {
    assert.equal(original.prepare('PRAGMA user_version').get().user_version, 4);
    assert.equal(original.prepare('SELECT id FROM works WHERE id=?').get(workId).id, workId);
    assert.ok(
      !original
        .prepare('PRAGMA table_info(works)')
        .all()
        .some((col) => col.name === 'speech_engine')
    );
    assert.ok(
      !original
        .prepare('PRAGMA table_info(voices)')
        .all()
        .some((col) => col.name === 'speech_engine')
    );
    assert.equal(original.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally {
    original.close();
  }
});

it('P1 方舟作品禁止使用旧千问试制、整集与后台制作接口', async (t) => {
  const { db, episodes, workId, episodeId, posts } = await setupTimedProduction(t);
  const input = { workId, episodeId, baseScriptRev: 1 };
  db.prepare('UPDATE characters SET voice_id=NULL WHERE work_id=?').run(workId);
  db.prepare("UPDATE works SET speech_engine='ark' WHERE id=?").run(workId);
  for (const result of [
    await episodes.planSegmentTrial({ ...input, segmentId: 'seg1' }),
    await episodes.planEpisodeProduce(input),
    await episodes.planProductionJob({ ...input, scope: 'episode' }),
  ]) {
    assert.equal(result.ok, false);
    assert.match(result.message, /火山方舟/);
  }
  assert.equal(db.prepare('SELECT count(*) n FROM quotes').get().n, 0);
  assert.equal(posts.length, 0);
});

it('P1 整本导入、单集新建都保存作品引擎，追加集无法覆盖', async (t) => {
  const { episodes, works } = await setupFixture(t, { transport: {} });
  const manuscriptText = '旁白：这是测试原稿。';
  const common = { mode: 'script', manuscriptText };
  await assert.rejects(episodes.createSingle({ ...common, work: { title: '缺少引擎' } }));
  await assert.rejects(
    works.importBook({
      ...common,
      work: { title: '缺少引擎' },
      action: 'skip',
      parts: [{ startOffset: 0, endOffset: manuscriptText.length, title: '测试', excluded: false }],
    })
  );
  const first = await episodes.createSingle({ ...common, work: { title: '单集', speechEngine: 'ark' } });
  const book = await works.importBook({
    ...common,
    work: { title: '整本', speechEngine: 'ark', outlineMd: '# 故事档案\n门外有风。' },
    action: 'skip',
    parts: [{ startOffset: 0, endOffset: manuscriptText.length, title: '测试', excluded: false }],
  });
  const copy = await works.configureEngine({ action: 'copy', workId: book.workId, engine: 'qwen' });
  assert.equal(copy.outlineMd, (await works.get(book.workId)).outlineMd);
  assert.equal(copy.manuscriptCount, 1);
  assert.equal(copy.hasPendingManuscript, true);
  assert.equal(copy.speechEngine, 'qwen');
  for (const { workId } of [first, book]) {
    assert.equal((await works.get(workId)).speechEngine, 'ark');
    await episodes.createSingle({ ...common, workId, episodeTitle: '追加' });
    await assert.rejects(episodes.createSingle({ ...common, workId, speechEngine: 'qwen' }));
    assert.equal((await works.get(workId)).speechEngine, 'ark');
  }
});

it('P1 回执未知时，即使角色已解绑也不能换引擎或重复发起', async (t) => {
  const { db, workId, run, plan, posts } = await setupTimedProduction(t, {
    afterPost: () => ({ status: 200, body: {} }),
  });
  await run(plan.jobId);
  assert.equal(db.prepare("SELECT count(*) n FROM requests WHERE state='unknown'").get().n, 1);
  db.prepare('UPDATE characters SET voice_id=NULL WHERE work_id=?').run(workId);
  assert.throws(() => db.prepare("UPDATE works SET speech_engine='ark' WHERE id=?").run(workId), /在途录音/);
  assert.equal(posts.length, 1);
});

it('P1a 改选核对绑定，取消旧制作方案且不发送请求', async (t) => {
  const { works, workId, posts, plan, confirm, db } = await setupTimedProduction(t, {
    cueLabels: [{ label: '敲门声', lineId: 'L1' }],
  });
  const work = await works.get(workId);
  const bindings = work.characters
    .filter((role) => role.voiceId)
    .map((role) => ({ characterId: role.id, voiceId: role.voiceId }));
  assert.ok(bindings.length);
  const input = { action: 'change', workId, from: 'qwen', engine: 'ark', bindings };
  await assert.rejects(works.configureEngine({ ...input, bindings: [] }), /角色绑定/);
  assert.equal((await works.get(workId)).speechEngine, 'qwen');
  const updated = await works.configureEngine(input);
  assert.equal(updated.speechEngine, 'ark');
  assert.ok(updated.characters.every((c) => !c.voiceId));
  assert.equal(db.prepare('SELECT state FROM production_runs WHERE id=?').get(plan.jobId).state, 'cancelled');
  assert.equal(
    db.prepare('SELECT state FROM production_run_effects WHERE run_id=?').get(plan.jobId).state,
    'cancelled'
  );
  assert.equal(db.prepare("SELECT state FROM generation_jobs WHERE kind='sfx'").get().state, 'cancelled');
  assert.equal((await confirm(plan.jobId)).ok, false);
  assert.equal(posts.length, 0);
});

it('P1a 录制后锁定，副本只继承创作资料，原作录音与绑定不变', async (t) => {
  const { works, workId, episodeId, episodes, plan, run, posts, db } = await setupTimedProduction(t, {
    segmentCount: 2,
    cueLabels: [{ label: '敲门声', lineId: 'L1' }],
  });
  assert.equal((await run(plan.jobId)).state, 'succeeded');
  const original = await episodes.get(workId, episodeId);
  await assert.rejects(
    works.configureEngine({ action: 'change', workId, from: 'qwen', engine: 'ark', bindings: [] }),
    /锁定/
  );
  const copy = await works.configureEngine({ action: 'copy', workId, engine: 'ark' });
  assert.notEqual(copy.id, workId);
  assert.equal(copy.speechEngine, 'ark');
  assert.equal(copy.speechEngineLocked, false);
  assert.ok(copy.characters.every((c) => !c.voiceId));
  const detail = await episodes.get(copy.id, episodeId);
  assert.ok(detail.lines.length);
  assert.deepEqual(
    detail.lines.map((l) => l.body),
    original.lines.map((l) => l.body)
  );
  assert.deepEqual(
    detail.segments.map((s) => s.reason),
    original.segments.map((s) => s.reason)
  );
  for (const table of ['quotes', 'production_runs', 'mixes']) {
    assert.equal(db.prepare('SELECT COUNT(*) n FROM ' + table + ' WHERE work_id=?').get(copy.id).n, 0);
  }
  assert.equal((await works.get(workId)).speechEngineLocked, true);
  assert.ok((await works.get(workId)).characters.some((c) => c.voiceId));
  assert.equal(detail.soundCues[0].label, original.soundCues[0].label);
  assert.equal(detail.soundCues[0].decision, 'pending');
  assert.equal(original.soundCues[0].decision, 'matched');
  assert.equal(posts.length, 3);
});

it('P1a 回执未知期间禁止改选或复制', async (t) => {
  const { works, workId, plan, run, posts } = await setupTimedProduction(t, {
    afterPost: () => ({ status: 200, body: {} }),
  });
  await run(plan.jobId);
  await assert.rejects(works.configureEngine({ action: 'copy', workId, engine: 'ark' }), /待核账/);
  await assert.rejects(
    works.configureEngine({ action: 'change', workId, from: 'qwen', engine: 'ark', bindings: [] }),
    /待核账/
  );
  assert.equal(posts.length, 1);
});

it('P0-03 署名对调、批量改派、声明保留、局部确认及改声后重新报价', async (t) => {
  let calls = 0;
  const { db, episodes, works, workId, episodeId, linId, vAlt } = await setupFixture(t, {
    review: false,
    transport: {
      async post() {
        calls++;
        throw new Error('不得发起付费请求');
      },
    },
  });
  const locate = { workId, episodeId };
  const review = (baseScriptRev, input = {}) =>
    episodes.reviewSpeakers({ ...locate, baseScriptRev, action: 'confirm', ...input });
  const plan = (baseScriptRev, segmentId) =>
    episodes.planProductionJob({ ...locate, baseScriptRev, scope: segmentId ? 'trial' : 'episode', segmentId });
  assert.equal((await plan(1)).firstIssueLineId, 'L1');
  assert.equal((await plan(1, 'seg1')).firstIssueLineId, 'L1');
  assert.equal((await episodes.planSegmentTrial({ ...locate, baseScriptRev: 1, segmentId: 'seg1' })).ok, false);
  assert.equal((await episodes.planEpisodeProduce({ ...locate, baseScriptRev: 1 })).ok, false);
  assert.equal(db.prepare('select count(*) n from quotes').get().n, 0);
  await review(1, { segmentId: 'seg1' });
  assert.equal((await plan(1)).firstIssueLineId, 'L2');
  const trial = await plan(1, 'seg1');
  assert.equal(trial.ok, true);
  episodes.cancelProductionJob({ ...locate, jobId: trial.jobId });
  await review(1);
  await episodes.updateLine({ ...locate, baseScriptRev: 1, lineId: 'L1', characterId: linId });
  const swapped = await episodes.updateLine({ ...locate, baseScriptRev: 2, lineId: 'L2', characterId: 'narrator' });
  assert.deepEqual(
    swapped.speakerReview.lines.map((r) => [r.level, r.confirmed]),
    [
      ['conflict', false],
      ['conflict', false],
      ['clear', true],
    ]
  );
  assert.deepEqual(
    swapped.speakerReview.lines.map((r) => r.suggestedId),
    ['narrator', linId, undefined]
  );
  await assert.rejects(review(3), /第 1 句/);
  await review(3, { action: 'keep', lineId: 'L1' });
  await assert.rejects(review(3), /第 2 句/);
  await episodes.batchAssignSpeaker({
    ...locate,
    baseScriptRev: 3,
    lineIds: ['L1', 'L2'],
    characterId: 'narrator',
    includeAssigned: true,
  });
  const changed = await episodes.updateLine({ ...locate, baseScriptRev: 4, lineId: 'L2', characterId: linId });
  assert.deepEqual(
    changed.lines.map((line) => line.characterId),
    ['narrator', linId, 'narrator']
  );
  assert.equal(changed.speakerReview.confirmed, false);
  await assert.rejects(review(4), /版本/);
  await review(5);
  const original = await plan(5);
  assert.equal(original.ok, true);
  await works.bindCharacterVoice({ workId, characterId: linId, voiceId: vAlt.voiceId });
  assert.equal((await episodes.get(workId, episodeId)).speakerReview.confirmed, true);
  const stale = await episodes.confirmProductionJob({
    ...locate,
    jobId: original.jobId,
    approveCost: true,
    consentToUpload: true,
  });
  assert.equal(stale.ok, false);
  assert.equal(calls, 0);
});

it('P0-03 更换音色保留已确认的归属，只为受影响的段报价并标记换声台词', async (t) => {
  const { episodes, works, workId, linId, vAlt, posts, plan, run, locator } = await setupTimedProduction(t);
  assert.equal((await run(plan.jobId)).state, 'succeeded');
  await works.bindCharacterVoice({ workId, characterId: linId, voiceId: vAlt.voiceId });
  const current = await episodes.get(workId, locator.episodeId);
  assert.equal(current.speakerReview.confirmed, true);
  const updated = await episodes.planProductionJob({ ...locator, baseScriptRev: 1, scope: 'episode' });
  assert.ok(updated.ok, updated.message);
  assert.deepEqual(
    updated.episode.recordSegments.map((s) => s.segmentNumber),
    [2]
  );
  assert.equal(updated.episode.reuseSegments.length, 1);
  assert.equal(updated.cast.members[0].characterId, linId);
  assert.equal(updated.cast.members[0].lines[0].change, 'voice');
  assert.equal(updated.cast.members[0].lines[0].recorded, true);
  assert.equal(posts.length, 2);
});

it('P0-03 拆开同句保留原文映射、段覆盖与人工归属，重开及调整演法不撤销校对', async (t) => {
  const body = '我说：“别动！”';
  const { db, episodes, workId, episodeId, linId, dir } = await setupFixture(t, {
    transport: {},
    narration: [['旁白', body, '沉声讲述']],
  });
  const locator = { workId, episodeId };
  const action = {
    ...locator,
    baseScriptRev: 1,
    action: 'split',
    lineId: 'L1',
    firstCharacterId: 'narrator',
    secondCharacterId: linId,
  };
  await assert.rejects(episodes.reviewSpeakers({ ...action, offset: 99 }), /拆分/);
  const split = await episodes.reviewSpeakers({ ...action, offset: 3 });
  assert.equal(split.lines.map((l) => l.body).join(''), body);
  assert.deepEqual(
    split.lines.map((l) => l.characterId),
    ['narrator', linId]
  );
  assert.deepEqual(
    split.lines.map((l) => l.position),
    [1, 2]
  );
  assert.deepEqual(
    split.segments[0].lineIds,
    split.lines.map((l) => l.id)
  );
  assert.equal(split.lines[0].sources[0].endOffset, split.lines[1].sources[0].startOffset);
  assert.equal(split.speakerReview.confirmed, false);
  await episodes.reviewSpeakers({ ...locator, baseScriptRev: 2, action: 'confirm' });
  const adjusted = await episodes.updateLine({
    ...locator,
    baseScriptRev: 2,
    lineId: split.lines[1].id,
    direction: '压低声音',
  });
  assert.equal(adjusted.speakerReview.confirmed, true);
  const accepted = await episodes.directorAccept({
    ...locator,
    baseScriptRev: 3,
    proposalId: 'offline-acting',
    changes: [{ lineId: split.lines[1].id, direction: '低声、语速放缓' }],
  });
  assert.equal(accepted.detail.speakerReview.confirmed, true);
  assert.ok(accepted.detail.lines[1].manualFields.includes('speaker'));
  assert.equal(accepted.detail.lines[1].characterId, linId);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  closeDatabase();
  initializeDatabase(dir);
  const { readEpisodeDetailInternal } = require('../../dist/modules/episodes/snapshot.js');
  const reopened = await readEpisodeDetailInternal(getDatabase(), workId, episodeId);
  assert.equal(reopened.speakerReview.confirmed, true);
  assert.deepEqual(
    reopened.lines.map((l) => l.characterId),
    ['narrator', linId]
  );
  assert.ok(reopened.lines[1].manualFields.includes('speaker'));
});

it('P1-03 删除前复核旧版配音、下载和未知回执，已核账后清理剧本与音轨并保留共享资产', async (t) => {
  let sends = 0;
  const { db, episodes, works, workId, episodeId, root } = await setupFixture(t, {
    transport: {
      async post() {
        if (++sends === 3) throw new Error('connection closed');
        return {
          status: 200,
          body: {
            request_id: 'offline-' + sends,
            output: { finish_reason: 'stop', audio: { url: 'https://dashscope.aliyuncs.com/recording.wav' } },
            usage: { duration: 1.5 },
          },
        };
      },
      async download() {
        if (sends === 4) throw new Error('download failed');
        return makeWav(1.5, sends === 1 ? 360 : 820);
      },
    },
  });
  const locator = { workId, episodeId };
  const run = async (forceRerecord = false) => {
    const plan = await episodes.planProductionJob({
      ...locator,
      baseScriptRev: 1,
      ...(forceRerecord ? { scope: 'trial', segmentId: 'seg1', forceRerecord } : { scope: 'episode' }),
    });
    assert.ok(plan.ok, plan.message);
    const confirmation = await episodes.confirmProductionJob({
      ...locator,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
    });
    assert.ok(confirmation.ok, confirmation.message);
    return (await waitForSettled(episodes, plan.jobId)).snapshot;
  };
  assert.equal((await run()).state, 'succeeded');
  assert.ok((await works.get(workId)).totalDurationSec > 0);
  const masterFile = path.join(
    root,
    db.prepare('SELECT relative_path FROM assets JOIN mixes ON assets.id=mixes.master_asset_id').get().relative_path
  );
  assert.ok(readFileSync(masterFile).length);
  const shared = db
    .prepare('SELECT DISTINCT sample_asset_id AS id FROM voices WHERE sample_asset_id IS NOT NULL')
    .all();
  assert.ok(shared.length);
  const remove = () => works.deleteEpisode(workId, episodeId);
  for (const state of ['unknown', 'received']) {
    const result = await run(true);
    assert.equal(result.state, 'failed');
    const pending = db.prepare('SELECT * FROM requests WHERE state=?').get(state);
    assert.ok(pending);
    await assert.rejects(remove(), /核账/);
    await assert.rejects(works.delete(workId), /核账/);
    assert.throws(() => db.prepare('DELETE FROM episodes WHERE work_id=? AND id=?').run(workId, episodeId), /核账/);
    assert.deepEqual(db.prepare('SELECT * FROM requests WHERE id=?').get(pending.id), pending);
    await episodes.recover({ ...locator, requestId: pending.id, action: 'acknowledge' });
  }
  assert.equal(sends, 4);
  const billing = db.prepare('SELECT * FROM billing_records ORDER BY local_id').all();
  assert.throws(() => db.exec('DELETE FROM lines'), /不可单独删除/);
  assert.throws(() => db.exec('DELETE FROM quotes'), /不可单独删除/);
  await remove();
  for (const table of [
    'scripts',
    'lines',
    'episode_speaker_reviews',
    'mixes',
    'mix_items',
    'requests',
    'recordings',
    'quotes',
    'production_runs',
  ])
    assert.equal(db.prepare('SELECT count(*) AS n FROM ' + table).get().n, 0);
  assert.equal((await works.get(workId)).totalDurationSec, 0);
  assert.throws(() => readFileSync(masterFile), { code: 'ENOENT' });
  for (const { id } of shared) {
    const row = db.prepare('SELECT relative_path FROM assets WHERE id=?').get(id);
    assert.ok(readFileSync(path.join(root, row.relative_path)).length);
  }
  assert.deepEqual(db.prepare('SELECT * FROM billing_records ORDER BY local_id').all(), billing);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
});

it('P0-03 千问整集逐句验证实际请求，错号、换音、改序均不发包，不触碰已完成录音', async (t) => {
  const { sceneAdapters } = require('../../dist/modules/production/scene-adapters.js');
  const sends = [];
  const { db, episodes, works, workId, episodeId, linId, root } = await setupFixture(t, {
    transport: {
      async post(_config, _action, body) {
        sends.push(body);
        return {
          status: 200,
          body: {
            request_id: 'ok-' + sends.length,
            output: { finish_reason: 'stop', audio: { url: 'https://dashscope.aliyuncs.com/recording.wav' } },
            usage: { duration: 1.5 },
          },
        };
      },
      async download() {
        return makeWav();
      },
    },
  });
  const voice = await registerVoice(db, root, {
    workspaceId: 'ws-r2-test',
    name: '不同干声',
    gender: 'female',
    wav: makeWav(1.5, 700),
  });
  await works.bindCharacterVoice({ workId, characterId: linId, voiceId: voice.voiceId });
  let mutate;
  const build = sceneAdapters.qwen.buildRequest;
  t.mock.method(sceneAdapters.qwen, 'buildRequest', (...args) => {
    const body = build(...args);
    if (body.input.references.length === 2) mutate(body.input);
    return body;
  });
  const run = async (change) => {
    mutate = change;
    const plan = await episodes.planProductionJob({ workId, episodeId, scope: 'episode', baseScriptRev: 1 });
    assert.ok(plan.ok, plan.message);
    const confirmation = await episodes.confirmProductionJob({
      workId,
      episodeId,
      jobId: plan.jobId,
      approveCost: true,
      consentToUpload: true,
    });
    assert.ok(confirmation.ok, confirmation.message);
    return (await waitForSettled(episodes, plan.jobId)).snapshot;
  };
  for (const change of [
    (input) => {
      input.text_prompt = input.text_prompt.replace(/@voice([12])/gu, (_, n) => '@voice' + (3 - Number(n)));
    },
    (input) => {
      input.references.reverse();
    },
    (input) => {
      input.text_prompt = input.text_prompt.split('\n\n').reverse().join('\n\n');
    },
  ]) {
    const blocked = await run(change);
    assert.equal(blocked.reasonCode, 'REQUEST_MAPPING', blocked.errorMessage);
    assert.match(blocked.errorMessage, /第 2 段第 2 句/);
    assert.equal(sends.length, 1);
    assert.equal(
      db.prepare("SELECT provider_request_id FROM requests WHERE segment_id='seg1' AND state='ready'").get()
        .provider_request_id,
      'ok-1'
    );
  }
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM requests WHERE state='failed' AND failure_stage='mapping' AND started_at IS NULL"
      )
      .get().n,
    3
  );
  assert.equal((await run(() => {})).state, 'succeeded');
  assert.equal(sends.length, 2);
  assert.match(sends[1].input.text_prompt, /林夏[\s\S]*@voice1 说：[\s\S]*旁白[\s\S]*@voice2 说：/u);
  assert.equal(
    sends[1].input.references[0].audio_data,
    'data:audio/wav;base64,' + makeWav(1.5, 700).toString('base64')
  );
});

for (const scene of [true, false]) {
  it('P0-04 千问' + (scene ? '场景稿' : '旧稿') + '无声分隔线仍逐句对照，冒用、跳过、误读一律不发送', async (t) => {
    const { sceneAdapters } = require('../../dist/modules/production/scene-adapters.js');
    const { decodeWavToStereo48k, encodeStereo48kToWav } = require('../../dist/modules/production/mixer.js');
    const narration = [
      ['旁白', '第一章 今夜', '开场轻声报幕'],
      ['旁白', '============', '分隔线完全不读，留半拍'],
      ['旁白', '你记得吗？', '问话时略微上扬'],
      ['旁白', '我一直记得。', '语气转为低沉'],
    ];
    const sent = [];
    const { db, episodes, workId, episodeId } = await setupFixture(t, {
      narration,
      performance: scene
        ? {
            s1: {
              voices: [{ characterId: 'narrator', description: '嗓音低沉' }],
              beats: narration.map((_, i) => ({ sourceIds: [i + 1], lineIds: ['L' + (i + 1)] })),
              ending: '收住尾音',
            },
          }
        : undefined,
      transport: {
        async post(_config, _action, body) {
          sent.push(body);
          return {
            status: 200,
            body: {
              request_id: 'off-' + sent.length,
              output: { finish_reason: 'stop', audio: { url: 'https://dashscope.aliyuncs.com/recording.wav' } },
              usage: { duration: 1.5 },
            },
          };
        },
        async download() {
          return encodeStereo48kToWav(decodeWavToStereo48k(makeWav()).samples);
        },
      },
    });
    let change;
    const build = sceneAdapters.qwen.buildRequest;
    t.mock.method(sceneAdapters.qwen, 'buildRequest', (...args) => {
      const body = build(...args);
      body.input.text_prompt = change(body.input.text_prompt);
      return body;
    });
    const run = async (mutate) => {
      change = mutate;
      const plan = await episodes.planProductionJob({ workId, episodeId, scope: 'episode', baseScriptRev: 1 });
      assert.ok(plan.ok, plan.message);
      const confirm = await episodes.confirmProductionJob({
        workId,
        episodeId,
        jobId: plan.jobId,
        approveCost: true,
        consentToUpload: true,
      });
      assert.ok(confirm.ok, confirm.message);
      return (await waitForSettled(episodes, plan.jobId)).snapshot;
    };
    for (const [mutate, pos] of [
      [(text) => text.replace(/^.*你记得吗？.*$/mu, '【无声停连】分隔线完全不读，留半拍'), 3],
      [(text) => text.replace(/^【无声停连】.*$/mu, ''), 2],
      [(text) => text.replace(/^【无声停连】.*$/mu, '旁白（@voice1）：“============”'), 2],
      [(text) => text.replace(/^.*我一直记得。.*$/mu, ''), 4],
    ]) {
      const blocked = await run(mutate);
      assert.equal(blocked.reasonCode, 'REQUEST_MAPPING', blocked.errorMessage);
      assert.ok(blocked.errorMessage.includes('第 ' + pos + ' 句'), blocked.errorMessage);
      assert.equal(sent.length, 0);
    }
    const done = await run((text) => text);
    assert.equal(done.state, 'succeeded', done.errorMessage);
    assert.equal(sent.length, 1);
    const text = sent[0].input.text_prompt;
    assert.doesNotMatch(text, /===/);
    assert.match(text, /第一章 今夜[\s\S]*【无声停连】[\s\S]*你记得吗？[\s\S]*我一直记得。/);
    assert.deepEqual(
      [...text.matchAll(/：“([^”]*)”/gu)].map((m) => m[1]),
      ['第一章 今夜', '你记得吗？', '我一直记得。']
    );
    assert.equal(
      db
        .prepare(
          "SELECT count(*) AS n FROM request_lines JOIN requests ON request_lines.request_id=requests.id WHERE requests.state='ready'"
        )
        .get().n,
      4
    );
    const detail = await episodes.get(workId, episodeId);
    assert.deepEqual(
      detail.lines.map((l) => l.body),
      narration.map((l) => l[1])
    );
    if (scene) assert.match(text, /随情绪转折/);
    const reuse = await episodes.planProductionJob({
      workId,
      episodeId,
      scope: 'trial',
      segmentId: 'seg1',
      baseScriptRev: 1,
    });
    assert.ok(reuse.ok, reuse.message);
    assert.equal(reuse.trial.reused, true);
    assert.equal(reuse.trial.compiledPreview, text);
    assert.equal(sent.length, 1);
  });
}

it('P0-04 整段只有无声分隔线时预检拦截，避免空读或计费', async (t) => {
  const { episodes, workId, episodeId, db } = await setupFixture(t, {
    transport: {},
    narration: [['旁白', '---', '分隔线，不读']],
  });
  const plan = await episodes.planProductionJob({ workId, episodeId, scope: 'episode', baseScriptRev: 1 });
  assert.equal(plan.ok, false);
  assert.match(plan.message, /只有无声分隔线/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM quotes').get().n, 0);
});

it('P3 千问新导演稿试制、返录与整集同段同输入；修改随段声音影响对应请求', async (t) => {
  const { db, episodes, workId, episodeId, settings, posts } = await setupTimedProduction(t);
  const { planVocalScope } = require('../../dist/modules/production/vocal-planner.js');
  const detail = await episodes.get(workId, episodeId);
  const scene = detail.scenes[0];
  scene.direction = '深夜旧屋，风声靠近';
  detail.context.performance = {
    [scene.id]: {
      chunkIndex: 0,
      ending: '在问句后留出呼吸，风声退远',
      voices: detail.work.characters.map((c) => ({ characterId: c.id, description: '说话轻而慢' })),
      beats: detail.lines.map((line, i) => ({ sourceIds: [i + 1], lineIds: [line.id] })),
    },
  };
  const plan = (opts) => planVocalScope(db, settings, detail, opts);
  const episode = await plan({ scope: 'episode' });
  assert.ok(episode.ok, episode.message);
  for (const job of episode.plannedJobs) {
    for (const forceRerecord of [false, true]) {
      const trial = await plan({ scope: 'trial', segmentId: job.segmentId, forceRerecord });
      assert.deepEqual(trial.plannedJobs, [job]);
      assert.equal(trial.trial.compiledPreview, job.compiledInput.textPrompt);
      assert.match(trial.trial.compiledPreview, /@voice1/);
      assert.doesNotMatch(trial.trial.compiledPreview, /录制干声|speaker:|@音频/);
    }
  }
  detail.segments[0].sceneSound = '第一句后风声立刻停下。';
  const edited = await plan({ scope: 'episode' });
  assert.notEqual(edited.plannedJobs[0].inputHash, episode.plannedJobs[0].inputHash);
  assert.equal(edited.plannedJobs[1].inputHash, episode.plannedJobs[1].inputHash);
  assert.equal(posts.length, 0);
});

for (const source of ['unknown', 'received', 'expired', 'repeated', 'quoted']) {
  it(`任务中心按实际发送归属保护音效回执（${source}），可核账重录或只续传下载`, async (t) => {
    const { createStudioTaskManager } = require('../../dist/modules/studio-tasks/index.js');
    const { hasUnsettledReceipts } = require('../../dist/modules/works/unsettled-receipts.js');
    let sends = 0;
    let fail = true;
    const transport = {
      async post(_config, _action, body) {
        const effect = !body.input?.references?.length;
        if (effect) sends++;
        if (effect && fail && source !== 'received' && source !== 'expired') throw new Error('ECONNRESET');
        const requestId = randomUUID();
        return {
          status: 200,
          body: {
            request_id: requestId,
            output: {
              finish_reason: 'stop',
              audio: {
                url: `https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/${requestId}.wav`,
                expires_at: Math.floor(Date.now() / 1000) + (fail && source === 'expired' ? -1 : 3600),
              },
            },
            usage: { duration: 1.5 },
          },
        };
      },
      async download() {
        if (fail) throw new Error('download timeout');
        return makeWav();
      },
    };
    const { db, episodes, workId, episodeId, speech, works } = await setupFixture(t, {
      cueLabels: [{ label: '钟楼屋檐下的雨声', lineId: 'L1' }],
      transport,
    });
    const tasks = createStudioTaskManager(db, episodes, () => {});
    t.after(() => tasks.dispose());
    const quote = () => episodes.planProductionJob({ workId, episodeId, scope: 'episode', baseScriptRev: 1 });
    const start = (jobId, approveCost = true) =>
      tasks.start({ mode: 'record', input: { jobId, workId, episodeId, consentToUpload: true, approveCost } });
    const pending = () => hasUnsettledReceipts(db, workId, episodeId);
    const first = await quote();
    assert.equal(first.ok, true);
    const effect = first.effects.items[0];
    const original = effect.generationJobId;
    if (source === 'quoted') {
      // 同一语音空间的独立音效，制作单只关联了报价，实际请求是工作台另行发起的。
      await speech.confirm({
        jobId: original,
        input: { kind: 'sfx', prompt: effect.prompt, seconds: effect.seconds },
        approveCost: true,
      });
      assert.equal(pending(), false, '仅报价引用的全局旧单不属于本集');
      episodes.cancelProductionJob({ workId, episodeId, jobId: first.jobId });
    } else {
      start(first.jobId);
      await waitForSettled(episodes, first.jobId);
      assert.equal(tasks.list()[0].reason, 'RECEIPT');
      assert.equal(pending(), true);
      await assert.rejects(works.delete(workId), /核账/);
    }
    let second = await quote();
    assert.equal(second.ok, true);
    assert.equal(second.effects.retryRequestCount, source === 'received' ? 0 : 1);
    assert.equal(pending(), source !== 'quoted', '报价不改变核账状态');
    assert.equal(sends, 1);
    if (source === 'unknown' || source === 'expired') {
      assert.throws(() => start(second.jobId, false), /回执|计费/);
      assert.equal(pending(), true);
      assert.equal(sends, 1);
    }
    if (source === 'repeated') {
      start(second.jobId);
      await waitForSettled(episodes, second.jobId);
      assert.equal(pending(), true);
      assert.equal(sends, 2);
      await assert.rejects(works.delete(workId), /核账/);
      const previous = second.effects.items[0].generationJobId;
      second = await quote();
      assert.equal(second.effects.items[0].retryJobId, previous);
    }
    fail = false;
    const retry = start(second.jobId);
    assert.equal(retry.status, 'running');
    const { snapshot } = await waitForSettled(episodes, second.jobId);
    assert.equal(snapshot.state, 'succeeded', snapshot.message);
    assert.equal(sends, source === 'received' ? 1 : source === 'repeated' ? 3 : 2);
    assert.equal(tasks.list().find((task) => task.id === second.jobId)?.status, 'done');
    assert.equal(pending(), false);
    assert.equal(
      db.prepare('SELECT state FROM generation_jobs WHERE id=?').get(original).state,
      source === 'received' ? 'ready' : source === 'expired' ? 'received' : 'unknown'
    );
    await works.delete(workId);
    assert.ok(db.prepare('SELECT id FROM generation_jobs WHERE id=?').get(original), '删除不改写平台回执');
  });
}
