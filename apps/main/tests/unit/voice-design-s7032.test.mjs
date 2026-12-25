import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const { getDatabase, initializeDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { SpeechService } = require('../../dist/modules/voices/service.js');
const { PLUS } = require('../../dist/modules/voices/qwen.js');

const previewText = '旧钟停下的时候，窗外的雨声也跟着停了下来。';

const makeWav = (seconds = 2, rate = 24000) => {
  const size = rate * seconds * 2;
  const bytes = Buffer.alloc(44 + size);
  bytes.write('RIFF');
  bytes.writeUInt32LE(36 + size, 4);
  bytes.write('WAVEfmt ', 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write('data', 36);
  bytes.writeUInt32LE(size, 40);
  return bytes;
};

const setup = async (t) => {
  closeDatabase();
  const root = mkdtempSync(path.join(tmpdir(), 'speech-s7032-'));
  const keys = new Map();
  const posts = [];
  const downloads = [];
  const codec = {
    async encrypt(value) {
      const token = randomBytes(32);
      keys.set(token.toString('hex'), value);
      return token;
    },
    async decrypt(b) {
      return keys.get(b.toString('hex'));
    },
  };
  const client = {
    async post(config, action, body, signal) {
      posts.push({ config, action, body, signal });
      if (body?.input?.action === 'delete_voice') {
        return { status: 200, body: { request_id: 'del-' + posts.length, output: {} } };
      }
      if (action === 'customization') {
        const b64 = makeWav(2).toString('base64');
        // 插入换行验证 Base64 清理容错
        const withNewlines = b64.slice(0, 64) + '\r\n' + b64.slice(64);
        return {
          status: 200,
          body: {
            request_id: 'design-req-' + posts.length,
            output: {
              voice_id: 'remote-design-' + posts.length,
              target_model: PLUS,
              preview_audio: { data: withNewlines },
            },
            usage: { count: 1 },
          },
        };
      }
      return {
        status: 200,
        body: {
          request_id: 'audition-req-' + posts.length,
          output: {
            finish_reason: 'stop',
            audio: {
              url: 'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/audition-' + posts.length + '.wav',
              expires_at: Math.floor(Date.now() / 1000) + 120,
            },
          },
          usage: { characters: previewText.length },
        },
      };
    },
    async download(url, proxy, signal) {
      downloads.push({ url, proxy, signal });
      return makeWav(2);
    },
  };

  initializeDatabase(root);
  const db = getDatabase();
  const settings = new SettingsService(db, codec);
  const service = new SpeechService(db, settings, codec, client);

  t.after(() => {
    service.dispose();
    closeDatabase();
    rmSync(root, { force: true, recursive: true });
  });

  await settings.apply({ type: 'preferences', patch: { workRoot: root } });
  await settings.apply({
    type: 'saveSpeech',
    draft: { workspaceId: 'ws-s7032', apiKey: 'sk-s7032-test', proxyMode: 'direct', customProxyUrl: '' },
  });

  return { root, db, settings, service, client, posts, downloads };
};

test('S7-032 性别与年龄组装进 voice_prompt、不传无效字段、冲突前置拦截且变更后指纹失效', async (t) => {
  const { db, service, posts } = await setup(t);

  // 1. 冲突组合（男声 + 少女女声）在 plan 阶段即被拦截，零数据库记录、零云端请求
  await assert.rejects(
    service.plan({
      kind: 'design',
      gender: 'male',
      age: 'young',
      prompt: '清亮甜美少女女声，轻快活泼',
      previewText,
    }),
    /男声.*女性声线/
  );
  assert.equal(posts.length, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM generation_jobs').get().n, 0);

  // 2. 正常男青年请求：组装进 voice_prompt，不向百炼发送不存在的 gender/age 参数
  const maleInput = {
    kind: 'design',
    gender: 'male',
    age: 'young',
    prompt: '沉稳克制，语速略缓',
    previewText,
  };
  const plan1 = await service.plan(maleInput);
  const job1 = await service.confirm({ jobId: plan1.job.id, input: maleInput, approveCost: true });
  assert.equal(job1.state, 'ready');
  assert.equal(job1.hasAudio, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.input.voice_prompt, '青年男声，沉稳克制，语速略缓');
  assert.equal('gender' in posts[0].body.input, false);
  assert.equal('age' in posts[0].body.input, false);
  assert.equal(job1.httpStatus, 200);
  assert.equal(typeof job1.timings?.waitReceiptMs, 'number');

  // 3. 更改性别后，不能拿着旧候选直接保存，也不能复用旧候选
  const femaleInput = { ...maleInput, gender: 'female' };
  await assert.rejects(
    service.save({
      jobId: job1.id,
      input: femaleInput,
      name: '错误复用的女声',
      profile: { gender: 'female', age: 'young', style: '' },
    }),
    /不一致/
  );
  const femalePlan = await service.plan(femaleInput);
  assert.equal(femalePlan.job.state, 'planned');
  assert.notEqual(femalePlan.job.id, job1.id);

  // 4. 按原男青年参数保存，original_prompt 保留干净正文，音色名称不参与生成指纹
  const voiceId = await service.save({
    jobId: job1.id,
    input: maleInput,
    name: '宋怀昭 · 定制男声',
    profile: { gender: 'male', age: 'young', style: '' },
  });
  const saved = db.prepare('SELECT original_prompt, gender, age_band FROM voices WHERE id = ?').get(voiceId);
  assert.equal(saved.original_prompt, '沉稳克制，语速略缓');
  assert.equal(saved.gender, 'male');
  assert.equal(saved.age_band, 'young');
});

test('S7-032 精准区分连接前失败(CONNECT_FAILED)、4xx 无 code 拒绝(REJECTED)与发包后超时(TIMEOUT/unknown)并支持核对后 retryJobId 脱离死锁', async (t) => {
  const { db, service, client, posts } = await setup(t);
  const origPost = client.post;
  const input = {
    kind: 'design',
    gender: 'male',
    age: 'middle',
    prompt: '厚重低沉，讲述平稳',
    previewText,
  };

  // 1. 连接前代理/DNS 失败 -> failed / CONNECT_FAILED，可直接重新生成（不被锁在 unknown）
  client.post = async () => {
    const err = new Error('connect failed');
    err.code = 'UND_ERR_CONNECT_TIMEOUT';
    throw err;
  };
  const p1 = await service.plan(input);
  const j1 = await service.confirm({ jobId: p1.job.id, input, approveCost: true });
  assert.equal(j1.state, 'failed');
  assert.equal(j1.reason, 'CONNECT_FAILED');

  // 2. HTTP 400 且无 data.code -> failed / REJECTED（不再误判为 unknown！）
  client.post = async () => ({ status: 400, body: {} });
  const p2 = await service.plan(input);
  assert.equal(p2.job.state, 'planned');
  const j2 = await service.confirm({ jobId: p2.job.id, input, approveCost: true });
  assert.equal(j2.state, 'failed');
  assert.equal(j2.reason, 'REJECTED');
  assert.equal(j2.httpStatus, 400);

  // 3. 发包后超时 -> unknown / TIMEOUT，普通 plan 返回同一条 unknown 绝不自动重发
  client.post = async () => {
    const err = new Error('The operation was aborted due to timeout');
    err.name = 'TimeoutError';
    throw err;
  };
  const p3 = await service.plan(input);
  const j3 = await service.confirm({ jobId: p3.job.id, input, approveCost: true });
  assert.equal(j3.state, 'unknown');
  assert.equal(j3.reason, 'TIMEOUT');
  assert.equal((await service.plan(input)).job.id, j3.id);

  // 4. 用户显式核对后带 retryJobId 重新生成 -> 成功生成新候选，旧 unknown 账单保持不变，重复确认旧 retry 被拒
  client.post = origPost;
  const retryA = await service.plan(input, { retryJobId: j3.id });
  const retryB = await service.plan(input, { retryJobId: j3.id });
  assert.equal(retryA.job.state, 'planned');
  await assert.rejects(
    service.confirm({ jobId: retryA.job.id, input, approveCost: true }),
    /核对/
  );
  const recovered = await service.confirm({
    jobId: retryA.job.id,
    input,
    approveCost: true,
    retryJobId: j3.id,
  });
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.hasAudio, true);
  await assert.rejects(
    service.confirm({ jobId: retryB.job.id, input, approveCost: true, retryJobId: j3.id }),
    /核对结果/
  );
  assert.equal(db.prepare('SELECT state FROM billing_records WHERE local_id = ?').get(j3.id).state, 'unknown');
  assert.equal(posts.length, 1);
});

test('S7-032 「换一个」多候选对比、新候选失败保留上一版、仅保存选中候选并安全清理未采用云端候选', async (t) => {
  const { db, service, client, posts } = await setup(t);
  const origPost = client.post;
  const input = {
    kind: 'design',
    gender: 'female',
    age: 'young',
    prompt: '清冷克制，短句干脆',
    previewText,
  };

  // 1. 生成候选 1
  const p1 = await service.plan(input);
  const c1 = await service.confirm({ jobId: p1.job.id, input, approveCost: true });
  assert.equal(c1.state, 'ready');
  assert.equal(c1.remoteId, 'remote-design-1');

  // 2. 换一个 -> 生成候选 2（相同描述不复用旧结果）
  const p2 = await service.plan(input, true);
  assert.equal(p2.job.state, 'planned');
  assert.notEqual(p2.job.id, c1.id);
  const c2 = await service.confirm({ jobId: p2.job.id, input, approveCost: true });
  assert.equal(c2.state, 'ready');
  assert.equal(c2.remoteId, 'remote-design-2');

  // 3. 再换一个但网络建连失败 -> 候选 3 失败，候选 1 与候选 2 均完好可播放
  client.post = async () => {
    const err = new Error('proxy down');
    err.code = 'ECONNREFUSED';
    throw err;
  };
  const p3 = await service.plan(input, true);
  const c3 = await service.confirm({ jobId: p3.job.id, input, approveCost: true });
  assert.equal(c3.state, 'failed');
  assert.equal((await service.sample({ jobId: c1.id })).length > 44, true);
  assert.equal((await service.sample({ jobId: c2.id })).length > 44, true);

  // 4. 选回候选 1 保存并绑定作品角色
  client.post = origPost;
  const savedVoiceId = await service.save({
    jobId: c1.id,
    input,
    name: '林夏 · 候选 1',
    profile: { gender: 'female', age: 'young', style: '' },
  });
  db.exec("INSERT INTO works(id,title,created_at,updated_at) VALUES ('w-c','测试剧',1,1)");
  db.prepare("UPDATE characters SET voice_id = ? WHERE work_id = 'w-c'").run(savedVoiceId);

  // 5. 同时传入候选 1（已保存绑定）与候选 2（未采用）调用安全清理：
  //    候选 1 必须跳过保护，候选 2 安全云端删除并记入 job_cloud_deletions，且原始核账记录保留！
  const gate = Promise.withResolvers();
  client.post = async (...args) => { await gate.promise; return origPost(...args); };
  const deleting = service.cleanupCandidates([c1.id, c2.id]);
  await assert.rejects(service.save({jobId:c2.id,input,name:'并发保存',profile:{gender:'female',age:'young',style:''}}), /正在清理/);
  gate.resolve();
  const cleanup = await deleting;
  assert.deepEqual(cleanup.skippedIds, [c1.id]);
  assert.deepEqual(cleanup.cleanedIds, [c2.id]);
  assert.deepEqual(cleanup.failures, []);

  const deletePost = posts.find((p) => p.body?.input?.action === 'delete_voice');
  assert.equal(deletePost.body.input.voice_id, 'remote-design-2');
  assert.equal(db.prepare('SELECT count(*) AS n FROM job_cloud_deletions WHERE job_id = ?').get(c2.id).n, 1);
  assert.equal(db.prepare('SELECT count(*) AS n FROM billing_records WHERE local_id = ?').get(c2.id).n, 1);

  // 6. 已被清理的候选 2 不得再被保存入库
  await assert.rejects(
    service.save({
      jobId: c2.id,
      input,
      name: '误存已清理候选',
      profile: { gender: 'female', age: 'young', style: '' },
    }),
    /已被清理/
  );
});

test('S7-032 云端音色已创建但样音缺失时仅沿用原音色重新合成试听，下载失败仅续传零重发', async (t) => {
  const { service, client, posts, downloads } = await setup(t);
  const origPost = client.post;
  const origDownload = client.download;
  const input = {
    kind: 'design',
    gender: 'male',
    age: 'elder',
    prompt: '苍老低沉，气息沉稳',
    previewText,
  };

  // 1. 首次创建云端音色成功，但内联 preview_audio 缺失 -> ready + hasAudio=false + PREVIEW_MISSING
  client.post = async (config, action, body, signal) => {
    const res = await origPost(config, action, body, signal);
    if (action === 'customization') res.body.output.preview_audio = null;
    return res;
  };
  const p1 = await service.plan(input);
  const designJob = await service.confirm({ jobId: p1.job.id, input, approveCost: true });
  assert.equal(designJob.state, 'ready');
  assert.equal(designJob.hasAudio, false);
  assert.equal(designJob.reason, 'PREVIEW_MISSING');

  // 2. 下一次 plan 自动转 audition 子任务，沿用原 remote_id，绝不重复创建云端音色
  client.post = origPost;
  client.download = async () => {
    throw new Error('download dropped');
  };
  const p2 = await service.plan(input);
  assert.equal(p2.job.kind, 'audition');
  assert.equal(p2.job.parentId, designJob.id);

  // 3. 试镜合成成功但下载中断 -> state=received，随后 recover 仅下载，POST 次数保持为 2（1 create + 1 audition）
  const audJob = await service.confirm({ jobId: p2.job.id, input, approveCost: true });
  assert.equal(audJob.state, 'received');
  assert.equal(posts.length, 2);

  client.download = origDownload;
  const recovered = await service.recover(audJob.id);
  assert.equal(recovered.state, 'ready');
  assert.equal(recovered.hasAudio, true);
  assert.equal(posts.length, 2, '重试下载绝不增加 POST 合成请求');
  assert.equal(downloads.length, 1);

  const savedId = await service.save({
    jobId: recovered.id,
    input,
    name: '老船头',
    profile: { gender: 'male', age: 'elder', style: '' },
  });
  assert.equal(savedId, designJob.id);
});
