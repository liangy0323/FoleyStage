import { seedLegacyVoice } from '../legacy-voice.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getDatabase, initializeDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { SpeechService } = require('../../dist/modules/voices/service.js');
const { checkedUrl, PLUS, NEXT } = require('../../dist/modules/voices/qwen.js');
const { readStudioCounts } = require('../../dist/modules/assets/studio-counts.js');
const { createLibrary } = require('../../dist/modules/assets/index.js');
const text = '等一下，你刚才不是说，今天不会下雨吗？';
const design = { kind: 'design', prompt: '音质明亮，收尾轻柔，带一点笑意', previewText: text };
const effect = { kind: 'sfx', seconds: 4, prompt: '门外，三声敲门' };
const profile = { gender: 'female', age: 'young', style: '自然' };
const wav = (seconds = 2, rate = 24000) => {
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
const clone = { kind: 'clone', audio: wav(6), fileName: '原声.wav', normalize: true, previewText: text };
const remote = 'https://sample.oss-cn-beijing.aliyuncs.com/preview.wav?Signature=private-test-link';
const setup = async (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'speech-unit-'));
  const keys = new Map(),
    posts = [],
    downloads = [];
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
      const output =
        action === 'customization'
          ? {
              voice_id: 'voice-' + posts.length,
              target_model: PLUS,
              ...(body.input.voice_prompt ? { preview_audio: { data: wav().toString('base64') } } : {}),
            }
          : { finish_reason: 'stop', audio: { url: remote, expires_at: Math.floor(Date.now() / 1000) + 60 } };
      return {
        status: 200,
        body: {
          request_id: 'request-' + posts.length,
          output,
          usage: body.model === NEXT ? { duration: 4 } : { characters: 22 },
        },
      };
    },
    async download(url, proxy, signal) {
      downloads.push({ url, proxy, signal });
      return wav(4);
    },
  };
  const open = () => {
    initializeDatabase(root);
    const db = getDatabase();
    const settings = new SettingsService(db, codec);
    const service = new SpeechService(db, settings, codec, client);
    return { db, settings, service };
  };
  const first = open();
  t.after(() => {
    closeDatabase();
    rmSync(root, { force: true, recursive: true });
  });
  await first.settings.apply({ type: 'preferences', patch: { workRoot: root } });
  const config = { workspaceId: 'ws-test', apiKey: 'fixture-voice-key', proxyMode: 'direct', customProxyUrl: '' };
  await first.settings.apply({ type: 'saveSpeech', draft: config });
  const run = async (input, extra = {}) => {
    const { job } = await first.service.plan(input);
    return first.service.confirm({ jobId: job.id, input, approveCost: true, ...extra });
  };
  return {
    ...first,
    client,
    posts,
    downloads,
    run,
    config,
    restart() {
      closeDatabase();
      return open();
    },
  };
};

test('P3a 火山目录分页签名查询，按官方 ID 匹配，失败不覆盖，不发送合成请求', async (t) => {
  const {db, settings, service, posts, restart}=await setup(t);
  const {MockAgent,getGlobalDispatcher,setGlobalDispatcher}=require('undici');
  const {readArkSample}=require('../../dist/modules/voices/ark-samples.js');
  const {inspectLocal,clearCache}=require('../../dist/modules/settings/maintenance.js');
  const root=db.prepare('SELECT work_root FROM preferences WHERE id=1').get().work_root;
  const [a,b,c,...rest]=(await createLibrary(db).voices()).presets;
  const agent=new MockAgent();
  const previous=getGlobalDispatcher();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  t.after(async()=>{setGlobalDispatcher(previous);await agent.close()});
  const query=()=>settings.apply({type:'syncArkSpeakers'});
  const draft={apiKey:'test-ark-only',proxyMode:'direct',customProxyUrl:''};
  await settings.apply({type:'saveArk',draft});
  await assert.rejects(query(), /Access Key/);
  const accessKeys={accessKeyId:'test-user-id',secretAccessKey:'private-test-key'};
  await assert.rejects(settings.apply({type:'saveArk',draft:{...draft,accessKeys:{accessKeyId:'incomplete'}}}),/格式/);
  const saved=await settings.apply({type:'saveArk',draft:{...draft,accessKeys}});
  assert.equal(saved.ark.hasAccessKeys,true);
  assert.ok(!JSON.stringify(saved).includes('test-user-id'));
  assert.equal((await settings.preflightSpeech('ark')).ok,false);
  const host='https://lf3-static.bytednsdoc.com';
  const api=agent.get('https://open.volcengineapi.com');
  const page=(Page)=>api.intercept({
    path:'/?Action=ListSpeakers&Version=2025-05-20',method:'POST',
    body:JSON.stringify({ResourceIDs:['seed-tts-2.0'],Page,Limit:30}),
    headers:{authorization:/^HMAC-SHA256 Credential=test-user-id\/\d{8}\/cn-beijing\/speech_saas_prod\/request, SignedHeaders=host;x-content-sha256;x-date, Signature=[a-f0-9]{64}$/}
  });
  const { ARK_AVATAR_BASE } = require('@foleystage/shared');
  const avatar = ARK_AVATAR_BASE+'测试头像.png';
  const list=[
    {VoiceType:a.speaker,ShortTrialURL:host+'.invalid/a.mp3',TrialURL:host+'/a.wav',Avatar:avatar},
    {VoiceType:c.speaker,TrialURL:host+'/x?token=private',Avatar:avatar+'?token=private'},
    {VoiceType:'unknown',TrialURL:host+'/invalid.wav'},
    ...rest.slice(0,27).map(p=>({VoiceType:p.speaker}))
  ];
  const first=()=>page(1).reply(200,{Result:{Total:31,Speakers:list}});
  first();
  page(2).reply(200,{Result:{Total:31,Speakers:[{VoiceType:b.speaker,ShortTrialURL:host+'/b.wav',Avatar:ARK_AVATAR_BASE+'../other.png'}]}});
  const synced=await query();
  assert.equal(synced.ark.sampleCount,2);
  assert.equal(synced.ark.catalogCount,30);
  assert.equal(synced.ark.avatarCount,1);
  const {presets}=await createLibrary(db).voices();
  assert.equal(presets.find(p=>p.id===a.id).avatarUrl,new URL(avatar).href);
  assert.equal(presets.filter(p=>p.avatarUrl).length,1);
  assert.equal((await settings.preflightSpeech('ark')).ok,true);
  first();
  page(2).reply(403,{ResponseMetadata:{Error:{Code:'AccessDenied',Message:'private-test-key'}}});
  await assert.rejects(query(),e=>e.message.includes('权限')&&!e.message.includes('private-test-key'));
  assert.equal(settings.read().ark.sampleCount,2);
  await assert.rejects(service.sample({voiceId:c.id}),/暂无官方样例/);
  agent.get(host).intercept({method:'GET',path:'/a.wav'}).reply(200,wav());
  agent.get(host).intercept({method:'GET',path:'/b.wav'}).reply(302,'',{headers:{location:'https://example.com'}});
  await assert.rejects(readArkSample(db,root,b.id,agent),/下载失败/);
  assert.deepEqual(await readArkSample(db,root,a.id,agent),wav());
  agent.assertNoPendingInterceptors();
  const next=restart();
  assert.equal((await next.settings.preflightSpeech('ark')).ok,true);
  assert.deepEqual(await next.service.sample({voiceId:a.id}),wav());
  assert.equal(await clearCache(next.db,(await inspectLocal(next.db)).cacheRevision),wav().length);
  await assert.rejects(readArkSample(next.db,root,a.id,agent),/下载失败/);
  const changed=await next.settings.apply({type:'saveArk',draft:{...draft,accessKeys:{...accessKeys,secretAccessKey:'new-test-secret'}}});
  assert.equal(changed.ark.sampleCount,0);
  assert.equal(changed.ark.avatarCount,0);
  assert.equal((await createLibrary(next.db).voices()).presets.filter(p=>p.avatarUrl).length,0);
  assert.equal((await next.settings.preflightSpeech('ark')).ok,false);
  const removed=await next.settings.apply({type:'removeArk'});
  assert.equal(removed.ark.hasAccessKeys,false);
  assert.equal(posts.length,0);
});

test('P3a Vivi 浮点 WAV 仅允许官方试听，拒绝截断的样例，正式制作仍要求整数 PCM', async (t) => {
  const {db, posts} = await setup(t);
  const {MockAgent} = require('undici');
  const {readArkSample} = require('../../dist/modules/voices/ark-samples.js');
  const {waveInfo} = require('../../dist/infrastructure/audio/index.js');
  const root = db.prepare('SELECT work_root FROM preferences WHERE id=1').get().work_root;
  const id = 'ark:zh_female_vv_uranus_bigtts';
  const host = 'https://lf3-static.bytednsdoc.com';
  db.prepare('INSERT INTO ark_speaker_samples(voice_id,sample_url) VALUES(?,?)').run(id,host+'/vv.wav');
  const bytes = wav();
  bytes.writeUInt16LE(3,20);
  bytes.writeUInt32LE(24000*4,28);
  bytes.writeUInt16LE(4,32);
  bytes.writeUInt16LE(32,34);
  assert.throws(()=>waveInfo(bytes),/WAV/);
  const agent = new MockAgent();
  agent.disableNetConnect();
  t.after(()=>agent.close());
  const wavRequest = () => agent.get(host).intercept({method:'GET',path:'/vv.wav'});
  wavRequest().reply(200,bytes.subarray(0,-4));
  await assert.rejects(readArkSample(db,root,id,agent),/下载失败/);
  wavRequest().reply(200,bytes);
  assert.deepEqual(await readArkSample(db,root,id,agent),bytes);
  agent.assertNoPendingInterceptors();
  assert.equal(posts.length,0);
});

test('不再注册或下载系统音色，旧库数据保留且不会出现在个人音色库', async (t) => {
  const { db, service, posts, downloads, restart } = await setup(t);
  assert.equal(db.prepare("SELECT count(*) AS n FROM voices WHERE kind='builtin'").get().n, 0);
  const voiceId = 'longanlingxin_v3.1';
  seedLegacyVoice(db, voiceId);
  assert.equal(readStudioCounts(db).voiceCount, 0);
  await assert.rejects(service.sample({ voiceId }), /已移除/);
  const reopened = restart();
  assert.equal(reopened.db.prepare("SELECT count(*) AS n FROM voices WHERE kind='builtin'").get().n, 1);
  assert.deepEqual((await createLibrary(reopened.db).voices()).items, []);
  await assert.rejects(reopened.service.sample({ voiceId }), /已移除/);
  assert.equal(downloads.length, 0);
  assert.equal(posts.length, 0);
});
test('设计预览、重播和保存复用一次结果，改名不重建，修改描述不能保存旧版', async (t) => {
  const { service, posts, downloads, db, run, restart } = await setup(t);
  const result = await run(design);
  assert.equal(result.state, 'ready');
  assert.equal(result.hasAudio, true);
  assert.equal(posts[0].body.input.target_model, PLUS);
  assert.equal(posts[0].body.input.voice_prompt, design.prompt);
  assert.equal(posts[0].body.parameters.response_format, 'wav');
  assert.deepEqual(await service.sample({ jobId: result.id }), wav());
  await assert.rejects(service.sfxDownload({ jobId: result.id }), /还不能下载/);
  assert.equal(readStudioCounts(db).voiceCount, 0);
  assert.equal((await service.plan(design)).job.id, result.id);
  const save = { jobId: result.id, input: design, name: '晴天', profile };
  await assert.rejects(service.save({ ...save, input: { ...design, prompt: '修改' } }));
  const voiceId = await service.save(save);
  assert.equal(await service.save({ ...save, name: '更名' }), voiceId);
  assert.equal(readStudioCounts(db).voiceCount, 1);
  assert.deepEqual(await restart().service.sample({ voiceId }), wav());
  assert.equal(downloads.length, 0);
  assert.equal(posts.length, 1);
});
test('设计音色云端删除成功才解绑，批量部分失败可重试，旧回执不可恢复', async (t) => {
  const { db, run, service, restart, posts,settings } = await setup(t);
  const removed=[];
  const library = createLibrary(db,settings,{async post(config,action,body){
    assert.equal(config.workspaceId,'ws-test');
    assert.equal(action,'customization');
    assert.equal(body.input.action,'delete_voice');
    removed.push(body.input.voice_id);
    if(removed.length===2)return {status:403,body:{}};
    return {status:200,body:{request_id:'del',output:{}}};
  }});
  const first = { jobId: (await run(design)).id, input: design, name: '旁白', profile };
  const id = await service.save(first);
  const other = { ...design, prompt: '清亮短促的声音' };
  const second = await service.save({ jobId: (await run(other)).id, input: other, name: '旁白', profile });
  db.exec("INSERT INTO works(id,title,created_at,updated_at) VALUES('work','测试',1,1)");
  db.prepare("UPDATE characters SET voice_id=? WHERE work_id='work'").run(id);
  const builtin = 'db38b2d5-7b90-4ed5-b457-a99bb403c6a3';
  db.prepare(
    "INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES(?,'builtin','系统','test','builtin','1',1)"
  ).run(builtin);
  await assert.rejects(library.deletePersonalVoices([id, builtin]));
  assert.equal((await library.voices()).bindings.length, 1);
  const partial=await library.deletePersonalVoices([id,id,second]);
  assert.deepEqual(partial.deletedIds,[id]);
  assert.equal(partial.detachedBindingCount,1);
  assert.equal(partial.failures[0].id,second);
  assert.equal((await library.voices()).items.length,1);
  assert.deepEqual((await library.deletePersonalVoices([second])).deletedIds,[second]);
  assert.deepEqual(removed,['voice-1','voice-2','voice-2']);
  const next = restart();
  const reopened = createLibrary(next.db);
  assert.equal((await reopened.stats()).voiceCount, 0);
  await assert.rejects(next.service.sample({ voiceId: id }), /已移除/);
  assert.notEqual((await next.service.plan(design)).job.id, id);
  await assert.rejects(next.service.save(first),/云端删除/);
  assert.deepEqual((await reopened.voices()).items,[]);
  assert.equal(posts.length, 2);
});
test('复刻必须重新核对原声、授权和参数。两笔费用独立，保存保留原声', async (t) => {
  const { service, posts, db } = await setup(t);
  const { job, needsConsent, estimatedMicros } = await service.plan(clone);
  assert.equal(needsConsent, true);
  assert.equal(job.estimatedMicros, 0);
  assert.ok(estimatedMicros > 0);
  const payment = { jobId: job.id, input: clone, approveCost: true };
  await assert.rejects(service.confirm(payment), /授权/);
  const ok = { ...payment, consentToUpload: true };
  await assert.rejects(service.confirm({ ...ok, input: { ...clone, audio: wav(7) } }));
  await assert.rejects(service.confirm({ ...ok, input: { ...clone, normalize: false } }));
  await assert.rejects(service.confirm({ ...ok, input: { ...clone, previewText: '改了' } }));
  assert.equal(posts.length, 0);
  const result = await service.confirm(ok);
  assert.equal(result.kind, 'audition');
  assert.equal(result.estimatedMicros, estimatedMicros);
  assert.equal(result.parentId, job.id);
  assert.equal(result.state, 'ready');
  assert.equal(posts[0].body.input.enable_volume_normalization, 'true');
  assert.match(posts[0].body.input.audio, /^data:audio\/wav;base64,/);
  assert.equal(posts[1].body.input.voice, 'voice-1');
  assert.equal(posts[1].body.input.text, text);
  assert.equal(posts[1].body.input.format, 'wav');
  const voiceId = await service.save({ jobId: result.id, input: clone, name: '甲', profile });
  const row = db.prepare('SELECT * FROM voices WHERE id=?').get(voiceId);
  assert.equal(row.job_id, job.id);
  assert.equal(row.clone_duration_ms, 6000);
  assert.equal(row.normalized, 1);
  assert.ok(row.rights_ref);
  assert.equal(db.prepare('SELECT count(*) n FROM billing_records').get().n, 2);
  assert.equal((await service.plan(clone)).job.id, result.id);
  assert.equal((await service.plan({ ...clone, previewText: '再试一次' })).job.kind, 'audition');
  assert.equal(posts.length, 2);
});
test('干声不信文件扩展名或前端时长，不符合规范时不创建任务', async (t) => {
  const { service, posts, db } = await setup(t);
  for (const audio of [wav(4), wav(61), wav(6, 8000), Buffer.alloc(10485761), wav(6).subarray(0, 44)])
    await assert.rejects(service.plan({ ...clone, audio }));
  for (const fileName of ['../source.wav', 'sample.mp3', 'sample.m4a', 'sample.txt'])
    await assert.rejects(service.plan({ ...clone, fileName }));
  await assert.rejects(service.plan({ ...design, previewText: '过短' }));
  await assert.rejects(service.plan({ ...design, prompt: '甲'.repeat(501) }));
  assert.equal(db.prepare('SELECT count(*) n FROM generation_jobs').get().n, 0);
  assert.equal(posts.length, 0);
});
test('克隆成功但试镜被拒，重启重试只合成试镜', async (t) => {
  const { run, client, posts, restart } = await setup(t);
  const post = client.post;
  let rejected = 0;
  client.post = async (...args) => {
    if (args[1] === 'SpeechSynthesizer' && !rejected++)
      return { status: 429, body: { code: 'RateLimit', request_id: 'test-limit' } };
    return post(...args);
  };
  const attempt = await run(clone, { consentToUpload: true });
  assert.equal(attempt.state, 'failed');
  assert.equal(attempt.reason, 'LIMIT');
  const { service } = restart();
  const { job, needsConsent } = await service.plan(clone);
  assert.equal(needsConsent, false);
  assert.equal(job.parentId, attempt.parentId);
  const result = await service.confirm({ jobId: job.id, input: clone, approveCost: true });
  assert.equal(result.state, 'ready');
  assert.deepEqual(
    posts.map((p) => p.action),
    ['customization', 'SpeechSynthesizer']
  );
});

test('下载只读取本地音效，不接收路径或触发入库，清理文件名', async (t) => {
  const { service, posts, db, run } = await setup(t);
  const count = db.prepare("SELECT count(*) AS n FROM library_items WHERE kind='sfx' AND removed_at IS NULL").get().n;
  const { id: jobId } = await run(effect);
  await assert.rejects(service.sfxDownload({ jobId, path: '/other' }));
  const { bytes, fileName } = await service.sfxDownload({ jobId, name: '房间/门:敲击.wav' });
  assert.equal(fileName, '房间-门-敲击.wav');
  assert.deepEqual(bytes, wav(4));
  assert.equal(
    (await service.sfxDownload({ jobId, name: 'CON.wav' })).fileName,
    '千问音效-' + jobId.slice(0, 8) + '.wav'
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM library_items WHERE kind='sfx' AND removed_at IS NULL").get().n, count);
  assert.equal(posts.length, 1);
});

test('Next 音效只上传声音描述和时长。候选确认后只入库一次，改时长不复用', async (t) => {
  const { service, posts, db, run } = await setup(t);
  const count = db.prepare("SELECT count(*) AS n FROM library_items WHERE kind='sfx' AND removed_at IS NULL").get().n;
  const job = await run(effect);
  assert.equal(posts[0].body.model, NEXT);
  assert.deepEqual(Object.keys(posts[0].body.input), ['text_prompt']);
  assert.match(posts[0].body.input.text_prompt, /4秒.*不含人声与音乐.*三声敲门/);
  assert.equal(job.state, 'ready');
  assert.equal(job.estimatedMicros, null);
  assert.equal(job.actualMicros, null);
  assert.equal(db.prepare("SELECT count(*) AS n FROM library_items WHERE kind='sfx' AND removed_at IS NULL").get().n, count);
  const save = {
    jobId: job.id,
    name: '敲门',
    input: effect,
    effect: { category: '日常', loop: false, keywords: ['敲门'] },
  };
  await assert.rejects(service.save({ ...save, input: { ...effect, seconds: 8 } }));
  assert.equal(await service.save(save), job.id);
  assert.equal(await service.save(save), job.id);
  assert.equal(db.prepare("SELECT count(*) AS n FROM library_items WHERE kind='sfx' AND removed_at IS NULL").get().n, count + 1);
  assert.equal(db.prepare('SELECT duration_ms FROM library_items WHERE id=?').get(job.id).duration_ms, 4000);
  assert.equal((await service.plan(effect)).job.id, job.id);
  assert.notEqual((await service.plan(effect, true)).job.id, job.id);
  assert.equal(posts.length, 1);
});
test('已扣费回执只续下载。签名链接不明文落库，重开后恢复，成功即清除凭据', async (t) => {
  const { service, client, db, run, restart, posts } = await setup(t);
  const download = client.download;
  client.download = async () => {
    throw new Error(remote);
  };
  const result = await run(effect);
  assert.equal(result.state, 'received');
  assert.equal(result.reason, 'DOWNLOAD');
  await assert.rejects(service.sfxDownload({ jobId: result.id }), /还不能下载/);
  const records = JSON.stringify(db.prepare('SELECT * FROM generation_jobs').all());
  assert.doesNotMatch(records, /private-test-link|fixture-voice-key|三声敲门/);
  assert.doesNotMatch(JSON.stringify(service.history()), /sealed|private-test-link/);
  const next = restart();
  assert.equal((await next.service.plan(effect, true)).job.id, result.id);
  client.download = download;
  const recovered = await next.service.recover(result.id);
  assert.equal(recovered.state, 'ready');
  assert.equal((await next.service.recover(result.id)).state, 'ready');
  assert.equal(posts.length, 1);
  assert.doesNotMatch(next.db.prepare('SELECT receipt_json FROM generation_jobs').get().receipt_json, /sealed/);
});
test('Plus 复刻试镜支持单声道流式头，失败后重启仅重下，编辑与删除不触发云端操作', async (t) => {
  const { client, run, restart, posts } = await setup(t);
  const data = wav(9.68);
  data.writeUInt32LE(0x7fffffbf, 4);
  data.writeUInt32LE(0x7fffff9b, 40);
  client.download = async () => data.subarray(0, -1);
  const failed = await run(clone, { consentToUpload: true });
  assert.equal(failed.reason, 'INVALID_WAV');
  const { service, db } = restart();
  client.download = async () => data;
  const plan = await service.plan(clone);
  assert.equal(plan.job.id, failed.id);
  const result = await service.recover(plan.job.id);
  assert.equal(result.durationMs, 9680);
  assert.deepEqual(await service.sample({ jobId: result.id }), wav(9.68));
  const request = { jobId: result.id, input: clone, name: '原音', profile };
  const id = await service.save(request);
  const lib = createLibrary(db);
  await lib.updateVoice({ id, name: '音色甲', gender: 'male', age: 'middle', style: '冷静' });
  await assert.rejects(lib.updateVoice({ id, prompt: '意外覆盖' }));
  seedLegacyVoice(db, 'xunanchuan_v3.1');
  await assert.rejects(lib.updateVoice({ id: 'xunanchuan_v3.1', name: '不能改' }));
  const [edited] = (await lib.voices()).items;
  assert.deepEqual([edited.name, edited.style, edited.age, edited.gender], ['音色甲', '冷静', 'middle', 'male']);
  assert.deepEqual(await service.sample({ voiceId: id }), wav(9.68));
  await lib.deletePersonalVoices([id]);
  assert.equal((await lib.stats()).voiceCount, 0);
  await assert.rejects(lib.updateVoice({ id, name: '已移除' }));
  assert.equal(await service.save(request), id);
  assert.equal(posts.length, 2);
});
test('素材能力已退出库接口，历史记录保持可读',async(t)=>{
const {db}=await setup(t);
const library=createLibrary(db);
for(const key of ['assets','audio','packStatus','importAsset','removeAssets'])assert.equal(key in library,false);
assert.equal(db.prepare('SELECT count(*) AS count FROM library_items').get().count,0);
});
test('Next 流式占位头按收齐的 PCM 帧修正，恢复、试听、下载和入库共用同一份声音', async (t) => {
  const { client, posts, db, run, restart } = await setup(t);
  // 复现真实 4 秒回执的文件结构，测试采样为本地构造。
  const data = Buffer.alloc(766860);
  Buffer.from('52494646bfffff7f57415645666d7420100000000100020080bb000000ee020004001000646174619bffff7f', 'hex').copy(
    data
  );
  data.writeInt16LE(-24000, 44);
  data.writeInt16LE(14000, data.length - 2);
  const before = db.prepare('SELECT count(*) n FROM assets').get().n;
  client.download = async () => data.subarray(0, data.length - 1);
  const job = await run(effect);
  assert.equal(job.state, 'received');
  assert.equal(job.reason, 'INVALID_WAV');
  assert.equal(db.prepare('SELECT count(*) n FROM assets').get().n, before);
  const next = restart().service;
  client.download = async () => data.subarray(0, 48044);
  assert.equal((await next.recover(job.id)).reason, 'INVALID_WAV');
  client.download = async () => data;
  const fixed = await next.recover(job.id);
  assert.equal(fixed.state, 'ready');
  assert.equal(fixed.durationMs, 3994);
  const bytes = await next.sample({ jobId: job.id });
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.readUInt32LE(40), bytes.length - 44);
  assert.deepEqual(bytes.subarray(44), data.subarray(44));
  assert.deepEqual((await next.sfxDownload({ jobId: job.id })).bytes, bytes);
  assert.equal((await next.plan(effect)).job.id, job.id);
  assert.equal(
    await next.save({
      jobId: job.id,
      input: effect,
      name: '脚步',
      effect: { category: '脚步', keywords: ['脚步'], loop: false },
    }),
    job.id
  );
  assert.equal(posts.length, 1);
});
test('普通 WAV 被截断或只有一处占位值时不修补，保留回执', async (t) => {
  const { service, client, run } = await setup(t);
  const data = wav(4);
  client.download = async () => data.subarray(0, data.length - 4);
  const job = await run(effect);
  assert.equal(job.reason, 'INVALID_WAV');
  data.writeUInt32LE(0x7fffffbf, 4);
  client.download = async () => data;
  assert.equal((await service.recover(job.id)).reason, 'INVALID_WAV');
});

test('音效时长支持 1 至 120 整秒，已知百炼 HTTP 回执升级到 HTTPS 后再下载', async (t) => {
  const { service, client, posts, downloads, run } = await setup(t);
  for (const seconds of [0, 1.5, 121]) await assert.rejects(service.plan({ ...effect, seconds }));
  for (const seconds of [1, 15, 60, 120]) {
    const plan = await service.plan({ ...effect, seconds });
    assert.doesNotMatch(plan.notice, /Token|6 元|12 元/);
    await service.cancel(plan.job.id);
  }
  const post = client.post;
  client.post = async (...args) => {
    const result = await post(...args);
    result.body.output.audio.url =
      'http://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sample.wav?Signature=private-test-link';
    return result;
  };
  const result = await run({ ...effect, seconds: 60 });
  assert.equal(result.state, 'ready');
  assert.match(posts[0].body.input.text_prompt, /约60秒/);
  assert.equal(
    downloads[0].url,
    'https://dashscope-result-bj.oss-cn-beijing.aliyuncs.com/sample.wav?Signature=private-test-link'
  );
  assert.throws(() => checkedUrl('http://other.oss-cn-beijing.aliyuncs.com/sample.wav'));
});

test('音效异常后需显式确认新任务，旧账不变，不能重复付费或串到其他内容', async (t) => {
  const { service, client, posts, db, run, restart } = await setup(t);
  const post = client.post;
  client.post = async (...args) => {
    const result = await post(...args);
    result.body.output.audio = null;
    return result;
  };
  const previous = await run(effect);
  assert.equal(previous.state, 'unknown');
  assert.equal(previous.reason, 'MISSING_AUDIO');
  const retryJobId = previous.id;
  const retry = { retryJobId };
  client.post = post;
  await assert.rejects(service.plan({ ...effect, seconds: 15 }, retry));
  await assert.rejects(service.plan(design, retry));
  const cancelled = await service.plan(effect, retry);
  await service.cancel(cancelled.job.id);
  assert.equal((await service.plan(effect)).job.id, retryJobId);
  const first = await service.plan(effect, retry);
  const second = await service.plan(effect, retry);
  const confirm = { jobId: first.job.id, input: effect, approveCost: true };
  await assert.rejects(service.confirm(confirm));
  assert.equal(posts.length, 1);
  const accepted = await service.confirm({ ...confirm, retryJobId });
  assert.equal(accepted.state, 'ready');
  await assert.rejects(service.confirm({ ...confirm, jobId: second.job.id, retryJobId }));
  assert.equal(db.prepare('SELECT state FROM billing_records WHERE local_id=?').get(retryJobId).state, 'unknown');
  assert.equal((await restart().service.plan(effect)).job.id, accepted.id);
  assert.equal(posts.length, 2);
});

test('请求结果不明禁止重发。未知、错误域名、重定向及不完整回执不自动补发', async (t) => {
  const { service, client, db, restart } = await setup(t);
  for (const url of [
    'http://localhost/a.wav',
    'https://oss-cn-beijing.aliyuncs.com.evil.test/file',
    'https://user:pass@dashscope.aliyuncs.com/a',
    'https://127.0.0.1/test',
    'https://oss-cn-beijing.aliyuncs.com:123/x',
  ])
    assert.throws(() => checkedUrl(url));
  let calls = 0;
  client.post = async () => {
    calls++;
    return {
      status: 200,
      body: { request_id: 'bad-url', output: { finish_reason: 'stop', audio: { url: 'https://evil.test/test.wav' } } },
    };
  };
  const job = (await service.plan(effect)).job;
  const res = await service.confirm({ jobId: job.id, input: effect, approveCost: true });
  assert.equal(res.state, 'unknown');
  assert.equal(res.requestId, 'bad-url');
  assert.equal(db.prepare('SELECT state FROM billing_records').get().state, 'unknown');
  const next = restart().service;
  assert.equal((await next.plan(effect, true)).job.id, job.id);
  assert.equal((await next.recover(job.id)).state, 'unknown');
  assert.equal(calls, 1);
});
test('预估阶段不扣费。过期、撤销、换空间、清空确认或重复提交均不能多发', async (t) => {
  const { service, settings, posts, config, db } = await setup(t);
  const plan = async () => ({ jobId: (await service.plan(effect)).job.id, input: effect, approveCost: true });
  const a = await plan();
  await assert.rejects(service.confirm({ ...a, approveCost: false }));
  assert.equal(service.cancel(a.jobId), true);
  assert.equal((await service.confirm(a)).state, 'cancelled');
  const b = await plan();
  await settings.apply({ type: 'saveSpeech', draft: { ...config, workspaceId: 'ws-other' } });
  await assert.rejects(service.confirm(b), /变更/);
  const c = await plan();
  const now = Date.now;
  try {
    Date.now = () => now() + 360000;
    await assert.rejects(service.confirm(c), /过期/);
  } finally {
    Date.now = now;
  }
  assert.equal(posts.length, 0);
  const d = await plan(),
    e = await plan();
  const both = await Promise.allSettled([service.confirm(d), service.confirm(d)]);
  assert.equal(both.filter((r) => r.status === 'fulfilled').length, 1);
  await assert.rejects(service.confirm(e));
  assert.equal((await service.confirm(d)).state, 'ready');
  assert.equal(posts.length, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM billing_records').get().n, 1);
});
test('发送途中停止，状态待核账，禁止重复克隆或启动后续试镜', async (t) => {
  const { service, client } = await setup(t);
  let begin;
  const started = new Promise((resolve) => {
    begin = resolve;
  });
  let calls = 0;
  client.post = async (_config, _action, _body, signal) => {
    calls++;
    begin();
    return new Promise((_resolve, reject) =>
      signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true })
    );
  };
  const { job } = await service.plan(clone);
  const pending = service.confirm({ jobId: job.id, input: clone, approveCost: true, consentToUpload: true });
  await started;
  assert.ok(service.cancel(job.id));
  assert.equal((await pending).state, 'unknown');
  assert.equal((await service.plan({ ...clone, previewText: '换一段台词' })).job.state, 'unknown');
  assert.equal(calls, 1);
});
test('设计已创建但样音损坏，下一次只报价试镜。已保存的外空间声音不能发起合成', async (t) => {
  const { service, client, settings, config, run, posts } = await setup(t);
  const post = client.post;
  client.post = async (...args) => {
    const result = await post(...args);
    if (args[1] === 'customization') result.body.output.preview_audio.data = 'YmFk';
    return result;
  };
  const parent = await run(design);
  assert.equal(parent.reason, 'PREVIEW_MISSING');
  assert.equal((await service.plan(design)).job.kind, 'audition');
  const sample = await run(design);
  const id = await service.save({ jobId: sample.id, input: design, name: '晴天', profile });
  await settings.apply({ type: 'saveSpeech', draft: { ...config, workspaceId: 'ws-other' } });
  await assert.rejects(service.plan({ kind: 'audition', voiceId: id, previewText: text }), /业务空间/);
  assert.equal(posts.length, 2);
});

test('设计音色删除不接受普通 404，云端成功但归档中断时重启仅补本地操作',async t=>{
  const {db,settings,run,service,restart}=await setup(t);
  const id=await service.save({jobId:(await run(design)).id,input:design,name:'测试',profile});
  let calls=0;
  const client={post:async()=>++calls===1?{status:404,body:{code:'NotFound',request_id:'missing'}}:{status:200,body:{request_id:'done',output:{}}}};
  const lib=createLibrary(db,settings,client);
  assert.equal((await lib.deletePersonalVoices([id])).failures[0].id,id);
  assert.equal((await lib.voices()).items.length,1);
  db.exec("CREATE TEMP TRIGGER fail_local BEFORE UPDATE OF archived_at ON voices BEGIN SELECT RAISE(ABORT,'test'); END");
  assert.match((await lib.deletePersonalVoices([id])).failures[0].message,/重试本地/);
  assert.equal((await lib.voices()).items[0].previewOnly,true);
  const next=restart();
  assert.deepEqual((await createLibrary(next.db,next.settings,client).deletePersonalVoices([id])).deletedIds,[id]);
  assert.equal(calls,2);
});
