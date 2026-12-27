import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { connect } from 'node:net';

const require = createRequire(import.meta.url);
const { initializeDatabase, getDatabase, closeDatabase } = require('../../dist/infrastructure/database/index.js');
const { SettingsService } = require('../../dist/modules/settings/service.js');
const { createConnectionCheck } = require('../../dist/modules/settings/probe.js');
const { getThinkingCapability, MODEL_PRESETS, PRESET_PROVIDERS } = require('@foleystage/shared');
const undici = require('undici');
const direct = { proxyMode: 'direct', customProxyUrl: '' };
const fields = { model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com/v1', ...direct };
const add = (label, patch = {}) => ({ type: 'addModel', provider: 'deepseek', label, fields: { ...fields, ...patch } });

/**
 * 隔离系统密钥库和用户目录。随机句柄代替密文，测试代码不依赖操作系统凭据。
 */
const setup = (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'foleystage-settings-'));
  t.after(() => {
    closeDatabase();
    rmSync(root, { recursive: true, force: true });
  });
  const values = new Map();
  const codec = {
    async encrypt(key) {
      if (key === 'fail') throw new Error('not-for-display');
      const bytes = randomBytes(32);
      values.set(bytes.toString('hex'), key);
      return bytes;
    },
    async decrypt(bytes) {
      const value = values.get(bytes.toString('hex'));
      if (!value) throw new Error('private-decryption-error');
      return value;
    },
  };
  const open = () => {
    initializeDatabase(root);
    return new SettingsService(getDatabase(), codec);
  };
  const service = open();
  return {
    service,
    root,
    codec,
    restart: () => {
      closeDatabase();
      return open();
    },
  };
};

it('浏览预设不入库，首项启用，切换、同厂商多模型、移除回退均可重开', async (t) => {
  const { service, restart } = setup(t);
  assert.equal(service.read().activeModelId, null);
  assert.equal(service.read().models.filter((m) => m.configured).length, 0);
  assert.equal(service.read().globalProxyUrl, 'http://127.0.0.1:7897');
  assert.equal(service.read().models.find((m) => m.provider === 'gemini').proxyMode, 'global');
  await assert.rejects(service.apply(add('DeepSeek')), /已存在/);
  const first = await service.apply(add(''));
  const id = first.activeModelId;
  assert.equal(first.models[0].label, fields.model);
  const second = await service.apply(add('校对'));
  const other = second.models[1].id;
  assert.equal(second.activeModelId, id);
  await service.apply({ type: 'activateModel', id: other });
  const next = restart();
  assert.equal(next.read().activeModelId, other);
  await assert.rejects(next.apply({ type: 'removeModel', id: 'deepseek' }), /预设/);
  assert.equal((await next.apply({ type: 'removeModel', id: other })).activeModelId, id);
  assert.equal((await next.apply({ type: 'removeModel', id })).activeModelId, null);
  await next.apply({ type: 'activateModel', id: 'kimi' });
  const personal = await next.apply(add('主创'));
  assert.equal((await next.apply({ type: 'removeModel', id: personal.activeModelId })).activeModelId, 'deepseek');
});

it('移除 Ollama 模板，已有本机配置仍可用。预设和个人模型可独立改名，不动凭据或档位', async (t) => {
  const { service, restart } = setup(t);
  assert.ok(!service.read().models.some((m) => m.provider === 'ollama'));
  await assert.rejects(service.apply({ ...add('本机'), provider: 'ollama' }));
  getDatabase().exec(`INSERT INTO chat_models(id,label,provider,preset_key,model,endpoint)
    VALUES('ollama','旧本机','ollama','ollama','test','http://127.0.0.1:11434')`);
  assert.equal((await service.chatConnection('ollama')).preset, false);
  const edit = (fields) => service.apply({ type: 'updateModel', id: 'deepseek', fields });
  await edit({ apiKey: 'keep-key', label: '新预设' });
  await service.apply({ type: 'setEffort', id: 'deepseek', model: fields.model, effort: 'low' });
  await edit({ label: '  编剧  ' });
  const saved = (await service.apply(add('测试'))).models.find((m) => m.label === '测试');
  await service.apply({ type: 'updateModel', id: saved.id, fields: { label: '个人' } });
  await assert.rejects(edit({ label: '个人' }), /已存在/);
  await assert.rejects(edit({ label: '名'.repeat(61) }));
  const next = restart();
  const model = await next.chatConnection('deepseek');
  assert.deepEqual([model.label, model.apiKey, model.effort, model.preset], ['编剧', 'keep-key', 'low', true]);
  assert.equal(next.read().models.find((m) => m.id === saved.id).label, '个人');
  const cleared = await next.apply({ type: 'updateModel', id: 'deepseek', fields: { label: ' ' } });
  assert.equal(cleared.models.find((m) => m.id === 'deepseek').label, fields.model);
  assert.ok(!(await next.apply({ type: 'removeModel', id: 'ollama' })).models.some((m) => m.provider === 'ollama'));
});

it('逐家检查八个预设的目录鉴权、路径、型号命中和缺失，兼容旧 Gemini 地址', async (t) => {
  const { service } = setup(t);
  let record;
  let found = true;
  const server = createServer((req, res) => {
    record = { path: req.url, method: req.method, headers: req.headers };
    const provider = req.url.split('/')[1];
    const id = found ? MODEL_PRESETS[provider][1] : 'other-model';
    res.end(JSON.stringify(provider === 'gemini' ? { models: [{ name: 'models/' + id }] } : { data: [{ id }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const check = createConnectionCheck(service);
  for (const provider of PRESET_PROVIDERS.filter((id) => id !== 'custom')) {
    const baseUrl = 'http://127.0.0.1:' + server.address().port + '/' + provider + new URL(MODEL_PRESETS[provider][2]).pathname;
    const save = (url) => service.apply({ type: 'updateModel', id: provider, fields: { ...direct, baseUrl: url, apiKey: 'fixture' } });
    await save(baseUrl);
    found = true;
    const probe = () => check({ type: 'model', id: provider });
    const result = await probe();
    assert.equal(result.ok, true, provider + result.message);
    assert.match(result.message, /尚未验证生成/);
    assert.equal(record.method, 'GET');
    const google = provider === 'gemini';
    const anthropic = provider === 'anthropic';
    assert.equal(record.path, new URL(baseUrl).pathname + (google ? '/models?pageSize=1000' : '/models'));
    assert.equal(record.headers['x-api-key'], anthropic ? 'fixture' : undefined);
    assert.equal(record.headers['x-goog-api-key'], google ? 'fixture' : undefined);
    assert.equal(record.headers.authorization, google || anthropic ? undefined : 'Bearer fixture');
    if (google) {
      await save(baseUrl + '/openai');
      assert.ok((await probe()).ok);
      assert.equal(record.path, '/gemini/v1beta/models?pageSize=1000');
    }
    found = false;
    assert.equal((await probe()).ok, false);
  }
});

it('GPT 和 Opus 使用各自的目录鉴权，重启保留超高档和已有的默认模型', async (t) => {
  const { service, restart } = setup(t);
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    res.end(JSON.stringify({ data: [{ id: 'gpt-6.3-astra' }, { id: 'claude-opus-5-6' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1';
  // 在本次测试的临时库中还原 S2 的档位约束。
  getDatabase().exec(`DROP TABLE model_efforts;
    CREATE TABLE model_efforts (
      model_id TEXT PRIMARY KEY REFERENCES chat_models(id) ON DELETE CASCADE,
      model TEXT NOT NULL,
      effort TEXT NOT NULL CHECK(effort IN ('off','on','low','medium','high','max'))
    ) STRICT;`);
  const original = (await service.apply(add('原来'))).activeModelId;
  await service.apply({ type: 'setEffort', id: original, model: fields.model, effort: 'high' });
  const next = restart();
  const check = createConnectionCheck(next);
  const ids = ['openai', 'anthropic'];
  for (const id of ids) {
    const model = next.read().models.find((m) => m.id === id);
    assert.equal(model.proxyMode, 'global');
    assert.deepEqual(model.capability.levels, ['low', 'medium', 'high', 'xhigh', 'max']);
    await next.apply({ type: 'updateModel', id, fields: { baseUrl, apiKey: 'fixture-' + id, ...direct } });
    await next.apply({ type: 'setEffort', id, model: model.model, effort: 'xhigh' });
    const result = await check({ type: 'model', id });
    assert.equal(result.ok, true, result.message);
    assert.match(result.message, /已找到/);
  }
  const after = restart().read();
  assert.equal(after.activeModelId, original);
  assert.equal(after.models.find((m) => m.id === original).effort, 'high');
  for (const id of ids) assert.equal(after.models.find((m) => m.id === id).effort, 'xhigh');
  assert.deepEqual(
    requests.map((r) => r.url),
    ['/v1/models', '/v1/models']
  );
  assert.equal(requests[0].headers.authorization, 'Bearer fixture-openai');
  assert.equal(requests[0].headers['x-api-key'], undefined);
  assert.equal(requests[1].headers.authorization, undefined);
  assert.equal(requests[1].headers['x-api-key'], 'fixture-anthropic');
  assert.equal(requests[1].headers['anthropic-version'], '2023-06-01');
});

it('思考偏好跟随配置，默认不发档位，未知模型不猜测，拒绝迟到的选择', async (t) => {
  const { service, restart } = setup(t);
  const id = (await service.apply(add('A'))).activeModelId;
  const second = (await service.apply(add('B'))).models[1].id;
  const set = { type: 'setEffort', id, model: fields.model, effort: 'max' };
  await service.apply(set);
  await service.apply({ type: 'activateModel', id: second });
  const next = restart();
  assert.deepEqual(
    next
      .read()
      .models.slice(0, 2)
      .map((m) => m.effort),
    ['max', null]
  );
  await assert.rejects(next.apply({ ...set, effort: 'medium' }), /不支持/);
  await next.apply({ ...set, effort: null });
  assert.equal(next.read().models[0].effort, null);
  await next.apply(set);
  await next.apply({ type: 'updateModel', id, fields: { model: 'unknown' } });
  await assert.rejects(next.apply(set), /已更改/);
  assert.equal(next.read().models[0].effort, null);
  assert.deepEqual(getThinkingCapability('custom', 'deepseek-flash').levels, []);
  assert.deepEqual(getThinkingCapability('doubao', 'doubao-seed-2-2-turbo-261215').levels, [
    'off',
    'low',
    'high',
    'max',
  ]);
  assert.deepEqual(getThinkingCapability('doubao', 'doubao-seed-2-1-pro').levels, ['off', 'low', 'medium', 'high']);
  assert.deepEqual(getThinkingCapability('glm', 'glm-4.5').levels, ['off', 'on']);
  assert.deepEqual(getThinkingCapability('kimi', 'moonshot-v1-32k').levels, []);
});

it('密钥隔离，修改接口地址需重新授权，编辑失败原子回滚，删除同步释放密文', async (t) => {
  const { service, restart, root } = setup(t);
  const key = 'only-in-memory-' + randomBytes(15).toString('hex');
  const view = await service.apply(add('测试', { apiKey: key }));
  const id = view.activeModelId;
  assert.equal(view.models[0].hasKey, true);
  assert(!JSON.stringify(view).includes(key));
  assert(!JSON.stringify(view).includes('apiKey'));
  const update = (fields) => service.apply({ type: 'updateModel', id, fields });
  await assert.rejects(update({ apiKey: 'fail' }), /安全存储/);
  await assert.rejects(update({ baseUrl: 'https://other.example.org' }), /重新填写/);
  await assert.rejects(update({ baseUrl: 'https://user:secret@example.org' }), /接口地址/);
  await assert.rejects(update({ apiKey: 'other', proxyMode: 'custom', customProxyUrl: 'bad' }), /代理/);
  await assert.rejects(update({ secret_ref: 'bad' }), /设置内容/);
  assert.equal((await service.chatConnection()).apiKey, key);
  const next = restart();
  assert(!readFileSync(path.join(root, 'foleystage.sqlite')).includes(key));
  assert.equal((await next.chatConnection()).apiKey, key);
  await next.apply({ type: 'removeModel', id });
  assert.equal(getDatabase().prepare('SELECT count(*) AS n FROM settings_secrets').get().n, 0);
});

it('千问只在显式保存时生效，拒绝数字 ID、非北京域名和无效代理，草稿测试只查目录', async (t) => {
  const { service, restart } = setup(t);
  const draft = {
    ...direct,
    workspaceId: 'https://llm-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    apiKey: 'demo-key',
  };
  const save = (patch) => service.apply({ type: 'saveSpeech', draft: { ...draft, ...patch } });
  for (const workspaceId of ['123456', 'sk-private', 'https://llm-demo.cn-beijing.maas.aliyuncs.com.evil.test']) {
    await assert.rejects(save({ workspaceId }), /北京业务空间/);
  }
  const saved = await save();
  assert.equal(saved.speech.workspaceId, 'llm-demo');
  await assert.rejects(save({ apiKey: '' }), /API Key/);
  await assert.rejects(save({ proxyMode: 'custom', customProxyUrl: 'file:///tmp' }), /代理/);
  const probe = createConnectionCheck(service);
  const mock = t.mock.method(undici, 'request', async (url, options) => {
    assert.equal(url, 'https://llm-next.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/customization');
    assert.equal(options.headers.authorization, 'Bearer draft-key');
    assert.deepEqual(JSON.parse(options.body), {
      model: 'voice-enrollment',
      input: { action: 'list_voice', page_index: 0, page_size: 1 },
    });
    return { statusCode: 200, body: [Buffer.from('{"output":{"voice_list":[]}}')] };
  });
  assert.equal(
    (await probe({ type: 'speech', draft: { ...draft, workspaceId: 'llm-next', apiKey: 'draft-key' } })).ok,
    true
  );
  assert.equal(mock.mock.callCount(), 1);
  const next = restart();
  assert.deepEqual(next.read().speech, saved.speech);
  assert.equal((await next.speechConnection()).apiKey, 'demo-key');
});

it('全局、独立、直连按次解析，保存顺序不反转，应用偏好重开保留', async (t) => {
  const { service, restart, root } = setup(t);
  const id = (await service.apply(add('A', { apiKey: 'demo', proxyMode: 'global' }))).activeModelId;
  const url = 'http://127.0.0.1:8899';
  const global = (url) => service.apply({ type: 'globalProxy', url });
  await global('');
  await assert.rejects(service.chatConnection(), /全局代理/);
  await Promise.all([global('http://localhost:1111'), global(url)]);
  assert.equal((await service.chatConnection()).proxyUrl, url);
  await service.apply({
    type: 'updateModel',
    id,
    fields: { proxyMode: 'custom', customProxyUrl: 'https://localhost:9888' },
  });
  assert.equal((await service.chatConnection()).proxyUrl, 'https://localhost:9888');
  await service.apply({ type: 'updateModel', id, fields: direct });
  assert.equal((await service.chatConnection()).proxyUrl, null);
  const patch = {
    workRoot: path.join(root, 'Audio'),
    exportFormat: 'flac',
    loudnessTarget: null,
    withLrc: false,
    skipStartupCheck: true,
  };
  await service.apply({ type: 'preferences', patch: { ...patch, workRoot: patch.workRoot + path.sep } });
  const saved = restart().read();
  for (const [k, v] of Object.entries(patch)) assert.equal(saved[k], v);
});

it('本地 HTTP 模型目录检测不切换默认、不重复提交、不跟随重定向或回显响应', async (t) => {
  const { service } = setup(t);
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    assert.equal(req.method, 'GET');
    assert.equal(req.url, '/v1/models');
    if (calls === 1) res.end(JSON.stringify({ data: [{ id: fields.model }] }));
    else {
      res.writeHead(302, { location: '/never' });
      res.end('secret');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/v1';
  const active = (await service.apply(add('A'))).activeModelId;
  const id = (await service.apply(add('B', { apiKey: 'demo', baseUrl: url }))).models[1].id;
  const probe = createConnectionCheck(service);
  const input = { type: 'model', id };
  const [one, two] = await Promise.all([probe(input), probe(input)]);
  assert.equal(one.ok, true);
  assert.match(two.message, /正在检测/);
  const redirected = await probe(input);
  assert.equal(redirected.ok, false);
  assert(!redirected.message.includes('secret'));
  assert.equal(calls, 2);
  assert.equal(service.read().activeModelId, active);
});

it('并发检测仅给指定服务走代理，全局与独立代理互不串线，代理不可用不改直连', async (t) => {
  const { service } = setup(t);
  const listen = async (server) => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    return 'http://127.0.0.1:' + server.address().port;
  };
  let calls = 0;
  const target = createServer((_req, res) => {
    calls++;
    res.end(JSON.stringify({ data: [{ id: fields.model }] }));
  });
  const baseUrl = (await listen(target)) + '/v1';
  const tunnels = [0, 0];
  const proxy = (index) => {
    const server = createServer();
    server.on('connect', (req, client, head) => {
      // 仅连接本用例临时启动的回环服务，不代理任何外部请求。
      assert.equal(req.url, '127.0.0.1:' + target.address().port);
      tunnels[index]++;
      const upstream = connect(target.address().port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      client.on('close', () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    return server;
  };
  const global = proxy(0);
  await service.apply({ type: 'globalProxy', url: await listen(global) });
  const customProxyUrl = await listen(proxy(1));
  for (const proxyMode of ['direct', 'global', 'custom']) {
    await service.apply(add(proxyMode, { baseUrl, apiKey: 'test', proxyMode, customProxyUrl }));
  }
  const probe = createConnectionCheck(service);
  const models = service.read().models.filter((m) => !m.preset);
  const results = await Promise.all(models.map((m) => probe({ type: 'model', id: m.id })));
  assert.deepEqual(
    results.map((r) => r.ok),
    [true, true, true]
  );
  assert.deepEqual(tunnels, [1, 1]);
  await new Promise((resolve) => global.close(resolve));
  assert.equal((await probe({ type: 'model', id: models[1].id })).ok, false);
  assert.equal(calls, 3);
});

it('根目录切换与重启保留旧音频、头像和去重引用，非法路径不覆盖原值', async (t) => {
  const { service, restart, root } = setup(t);
  const { storeAudio, storeAvatar, readMedia } = require('../../dist/infrastructure/storage/index.js');
  const set = (workRoot) => service.apply({ type: 'preferences', patch: { workRoot } });
  const a = path.join(root, 'a'),
    b = path.join(root, 'b');
  await set(a);
  const dry = await storeAudio(getDatabase(), a, 'voices/dry', Buffer.from('source'));
  const image = await storeAvatar(getDatabase(), a, Buffer.from('avatar'));
  await set(b);
  const imported = await storeAudio(getDatabase(), b, 'imports/audio', Buffer.from('file'));
  assert.equal(await storeAudio(getDatabase(), b, 'imports/audio', Buffer.from('source')), dry);
  await assert.rejects(set(path.join(root, 'foleystage.sqlite', 'bad')), /不可读写/);
  assert.equal(service.read().workRoot, b);
  const c = path.join(root, 'c');
  await set(c);
  assert.equal(restart().read().workRoot, c);
  for (const [id, kind, data] of [
    [dry, 'audio', 'source'],
    [image, 'image', 'avatar'],
    [imported, 'audio', 'file'],
  ])
    assert.equal((await readMedia(getDatabase(), c, id, kind)).toString(), data);
});

it('仅清理当前根目录内已确认的内置样音，拒绝过期清单、目录链接，保留其他文件和时间', async (t) => {
  const { service, restart, root } = setup(t);
  const { cachePreview, inspectLocal, clearCache } = require('../../dist/modules/settings/maintenance.js');
  const { mkdirSync, writeFileSync, symlinkSync } = require('node:fs');
  const workRoot = path.join(root, 'workspace');
  await service.apply({ type: 'preferences', patch: { workRoot } });
  const db = getDatabase();
  const id = 'db38b2d5-7b90-4ed5-b457-a99bb403c6a3';
  db.prepare(
    "INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES(?,'builtin','系统','test','builtin','1',1)"
  ).run(id);
  const initial = await inspectLocal(db);
  assert.equal(initial.cacheBytes, 0);
  await cachePreview(workRoot, id, Buffer.from('preview'));
  const keep = path.join(workRoot, 'cache', 'foleystage', 'user.wav');
  writeFileSync(keep, 'safe');
  await assert.rejects(clearCache(db, initial.cacheRevision), /缓存已变化/);
  const current = await inspectLocal(db);
  assert.equal(current.cacheBytes, 7);
  const result = await clearCache(db, current.cacheRevision);
  assert.equal(result, 7);
  assert.equal((await inspectLocal(db)).cacheBytes, 0);
  assert.equal(readFileSync(keep, 'utf8'), 'safe');
  const reopened = restart();
  assert.ok((await inspectLocal(getDatabase())).cacheClearedAt > 0);
  const other = path.join(root, 'other');
  mkdirSync(other);
  symlinkSync(workRoot, path.join(other, 'cache'), 'junction');
  await assert.rejects(reopened.apply({ type: 'preferences', patch: { workRoot: other } }), /不可读写/);
});

it('更新源未配不联网，拒绝非 HTTPS 和无效响应，失败后可重试，稳定版本按数字比较', async () => {
  const { checkUpdates } = require('../../dist/modules/settings/maintenance.js');
  let count = 0;
  const request = async (_url, options) => {
    count++;
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal);
    if (count === 1) throw Error('offline');
    if (count === 2) return new Response('X'.repeat(16385));
    return Response.json({ version: count === 3 ? 'invalid' : '1.10.0' });
  };
  assert.match((await checkUpdates('1.0.0', '', request)).message, /未配置更新源/);
  assert.equal((await checkUpdates('1.0.0', 'http://invalid', request)).status, 'error');
  assert.equal(count, 0);
  const check = (v) => checkUpdates(v, 'https://example.test/version.json', request);
  for (let i = 0; i < 3; i++) assert.equal((await check('1.9.0')).status, 'error');
  assert.equal((await check('1.9.0')).status, 'available');
  assert.equal((await check('1.10.0')).status, 'current');
  assert.equal((await check('2.0.0')).status, 'current');
});

it('P1 方舟独立加密、替换和删除，仅 API Key 不通过音色库预检，凭据不回显', async (t) => {
  const { service, restart } = setup(t);
  const save = (draft) => service.apply({ type: 'saveArk', draft: { ...direct, ...draft } });
  const secret = 'test-ark-local-only';
  const read = await save({ apiKey: secret });
  assert.equal(read.ark.hasKey, true);
  assert.equal(read.speech.hasKey, false);
  assert.equal((await service.preflightSpeech('ark')).ok, false);
  assert.equal((await service.preflightSpeech('qwen')).ok, false);
  await assert.rejects(service.preflightSpeech('doubao'), /配音引擎/);
  const first = await service.recordingConnection('ark');
  assert.equal(first.apiKey, secret);
  assert.equal(first.service, 'volcengine-ark');
  assert.ok(!('workspaceId' in first));
  assert.ok(!JSON.stringify(read).includes(secret));
  assert.ok(!JSON.stringify(read).includes(first.accountScope));
  assert.ok(read.models.every((model) => !model.hasKey));
  assert.equal(getDatabase().prepare('SELECT count(*) n FROM settings_secrets').get().n, 1);
  await assert.rejects(save({ apiKey: '', workspaceId: 'workspace' }), /格式有误/);
  await assert.rejects(save({ apiKey: '' }), /API Key/);
  await assert.rejects(save({ apiKey: 'fail' }), /安全存储/);
  assert.equal((await service.recordingConnection('ark')).apiKey, secret);
  await save({ proxyMode: 'custom', customProxyUrl: 'http://127.0.0.1:7897' });
  const proxy = await service.recordingConnection('ark');
  assert.equal(proxy.accountScope, first.accountScope);
  assert.equal(proxy.proxyUrl, 'http://127.0.0.1:7897');
  await save({ apiKey: 'replacement' });
  const reopened = restart();
  const current = await reopened.recordingConnection('ark');
  assert.equal(current.apiKey, 'replacement');
  assert.notEqual(current.accountScope, first.accountScope);
  assert.equal(getDatabase().prepare('SELECT count(*) n FROM settings_secrets').get().n, 1);
  await reopened.apply({ type: 'saveSpeech', draft: { ...direct, workspaceId: 'ws-test', apiKey: 'qwen-private' } });
  await reopened.apply({ type: 'removeArk' });
  const final = restart();
  assert.equal(final.read().ark.hasKey, false);
  assert.equal((await final.preflightSpeech('ark')).ok, false);
  assert.equal((await final.preflightSpeech('qwen')).ok, true);
  assert.equal((await final.recordingConnection('qwen')).apiKey, 'qwen-private');
  assert.equal(getDatabase().prepare('SELECT count(*) n FROM settings_secrets').get().n, 1);
});
