import assert from 'node:assert/strict';
import { MODEL_PRESETS } from '@foleystage/shared';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AgentService } from '../../dist/agent/runtime/service.js';
import { executeTask } from '../../dist/agent/runtime/execute.js';
import { readUsage } from '../../dist/agent/providers/provider.js';

const request = (extra = {}) => ({
  kind: 'discussion',
  operationId: randomUUID(),
  workId: 'w',
  providerId: 'deepseek',
  model: 'deepseek-flash',
  effort: 'high',
  request: '请讨论大纲',
  ...extra,
});
const config = {
  provider: 'deepseek',
  model: 'deepseek-flash',
  baseUrl: 'http://127.0.0.1',
  effort: 'high',
  apiKey: 'fake-key',
  proxyUrl: null,
};
const task = (connection, overrides = {}) => ({
  kind: 'discussion',
  context: '测试',
  connection: { ...config, ...connection },
  budget: { steps: 2, tokens: 64000, tools: 4, timeout: 5000, ...overrides },
});
const receipt = { type: 'receipt', receipt: { input: 4, output: 12, total: 16, requestId: null }, failed: false };
const begin = { type: 'begin', phase: 'model' };
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../database/schema.sql', import.meta.url), 'utf8'));
  db.exec("INSERT INTO works(id,title,created_at,updated_at) VALUES('w','本剧',1,1),('other','其他',1,1)");
  const children = [];
  const service = new AgentService(
    db,
    { chatConnection: async () => ({ ...config, id: 'deepseek', configured: true }) },
    () => {
      const child = new EventEmitter();
      child.messages = [];
      child.postMessage = (data) => child.messages.push(data);
      child.kill = () => {
        child.killed = true;
      };
      child.send = (...events) => events.forEach((e) => child.emit('message', e));
      children.push(child);
      return child;
    }
  );
  t.after(() => {
    service.dispose();
    db.close();
  });
  return { service, db, children };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const complete = { type: 'complete', text: '建议' };
test('仅可分页读取本剧。相同编号只调一次，完成后恢复结果，用量不加工具', async (t) => {
  const { service, db, children } = fixture(t);
  const req = request();
  const p = service.run(req, () => {});
  const dup = service.run(req, () => {});
  await tick();
  assert.equal(children.length, 1);
  const child = children[0];
  child.send(begin, { type: 'read', seq: 1, input: { section: 'cast', page: 0 } }, receipt, begin, receipt, complete);
  assert.match(child.messages[1].content, /旁白/);
  const result = await p;
  assert.equal(result.state, 'succeeded');
  assert.deepEqual(result.usage, { calls: 2, tools: 1, knownTokens: 32, missing: 0 });
  assert.deepEqual(await dup, result);
  assert.deepEqual(await service.run(req, () => {}), result);
  await assert.rejects(service.run({ ...req, request: '改变了' }, () => {}));
  assert.equal(db.prepare('SELECT count(*) n FROM conversation').get().n, 2);
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM ai_runs').all()), /请讨论大纲|fake-key/);
});
test('工作进程退出保留中断信息，继续只抢占一次，过期回执无效', async (t) => {
  const { service, db, children } = fixture(t);
  const req = request();
  const p = service.run(req, () => {});
  await tick();
  children[0].send(begin);
  children[0].emit('exit', 1);
  assert.equal((await p).state, 'paused');
  const paused = service.pending('w');
  assert.deepEqual(paused, [{ input: req, attempt: 1 }]);
  assert.deepEqual(service.pending('other'), []);
  const next = service.run(paused[0].input, () => {}, paused[0].attempt);
  await assert.rejects(service.run(req, () => {}, 1));
  await tick();
  assert.equal(service.stop({ operationId: req.operationId, attempt: 1 }), false);
  children[0].send(receipt, complete);
  children[1].send(begin, receipt, complete);
  const result = await next;
  assert.equal(result.attempt, 2);
  assert.deepEqual(service.pending('w'), []);
  assert.equal(result.usage.missing, 1);
  assert.deepEqual(
    db
      .prepare('SELECT state FROM ai_steps ORDER BY step_no')
      .all()
      .map((r) => r.state),
    ['interrupted', 'succeeded']
  );
});
test('停止拦截晚到正文，版本变化不允许继续或交稿', async (t) => {
  const { service, db, children } = fixture(t);
  for (const mode of ['stop', 'stale', 'resume']) {
    const req = request();
    const p = service.run(req, () => {});
    await tick();
    const child = children.at(-1);
    child.send(begin);
    if (mode === 'stop') service.stop({ operationId: req.operationId, attempt: 1 });
    if (mode === 'resume') child.emit('exit', 1);
    db.exec("UPDATE works SET book_rev=book_rev+1,outline_md='改稿' WHERE id='w'");
    child.send(receipt, complete);
    const result = await p;
    if (mode === 'resume') assert.equal((await service.run(req, () => {}, 1)).state, 'stale');
    else assert.equal(result.state, mode === 'stop' ? 'cancelled' : 'stale');
  }
  assert.equal(db.prepare('SELECT count(*) n FROM conversation').get().n, 0);
});
test('独立声音不造作品，拒绝工具、伪造地址和错误档位', async (t) => {
  const { service, db, children } = fixture(t);
  const { workId: _workId, ...req } = request({
    kind: 'voice_prompt',
    draft: '',
    preview: '',
    name: '',
    age: '青年',
    gender: '女声',
  });
  await assert.rejects(service.run({ ...req, request: '  ' }, () => {}));
  assert.equal(children.length, 0);
  await assert.rejects(service.run({ ...req, baseUrl: 'http://bad' }, () => {}));
  const p = service.run(req, () => {});
  await tick();
  children[0].send(begin, { type: 'read', seq: 1, input: { section: 'cast', page: 0 } });
  assert.equal((await p).state, 'failed');
  assert.equal(db.prepare('SELECT count(*) n FROM ai_runs').get().n, 0);
  assert.equal((await service.run(request({ effort: null }), () => {})).reason, 'MODEL_CHANGED');
  assert.equal(children.length, 1);
});
test('漏报不能伪造为零，总数仅在能证实时补算', () => {
  assert.equal(readUsage({ raw: { prompt_tokens: 1 }, outputTokens: 0 }, null).total, null);
  assert.equal(readUsage({ raw: { prompt_tokens: 0, completion_tokens: 2 } }, null).total, 2);
  assert.equal(readUsage({ raw: { total_tokens: 10 } }, null).output, null);
  assert.equal(readUsage({ raw: { completion_tokens: 7 }, reasoningTokens: 0 }, null).reasoning, null);
  assert.equal(readUsage({ raw: { completion_tokens_details: { reasoning_tokens: 0 } } }, null).reasoning, 0);
  const usage = readUsage({ raw: { output_tokens: 11, output_tokens_details: { reasoning_tokens: 4 } } }, null);
  assert.equal(usage.output, 11);
  assert.equal(usage.reasoning, 4);
  const google = readUsage({ raw: { promptTokenCount: 9, candidatesTokenCount: 6, thoughtsTokenCount: 3 } }, null);
  assert.deepEqual([google.output, google.reasoning, google.total], [9, 3, 18]);
});
async function server(t, respond) {
  const bodies = [];
  const http = createServer(async (req, res) => {
    let data = '';
    for await (const s of req) data += s;
    const body = JSON.parse(data);
    bodies.push({ body, url: req.url, headers: req.headers });
    respond(res, bodies.length, body);
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => {
    http.closeAllConnections();
    http.close();
  });
  return { baseUrl: 'http://127.0.0.1:' + http.address().port + '/v1', bodies };
}
function reply(res, call = false) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'x-request-id': 'req-01' });
  const tool = {
    index: 0,
    id: 'call-1',
    type: 'function',
    function: { name: 'readWork', arguments: '{"section":"outline","page":0}' },
  };
  const write = (data) => res.write('data: ' + JSON.stringify(data) + '\n\n');
  write({ choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '隐藏推理' }, finish_reason: null }] });
  write({
    choices: [
      {
        index: 0,
        delta: call ? { tool_calls: [tool] } : { content: '声音自然' },
        finish_reason: call ? 'tool_calls' : 'stop',
      },
    ],
  });
  write({
    choices: [],
    usage: {
      prompt_tokens: 10,
      completion_tokens: 5,
      completion_tokens_details: { reasoning_tokens: 2 },
      total_tokens: 15,
    },
  });
  res.end('data: [DONE]\n\n');
}
async function run(input, signal = new AbortController().signal) {
  const events = [];
  await executeTask(
    input,
    signal,
    (e) => events.push(e),
    async () => '本剧大纲'
  );
  return events;
}
test('不同模型请求并发直连和两路隔离代理，代理关闭后不走直连', async (t) => {
  const { baseUrl, bodies } = await server(t, (res) => reply(res));
  const tunnels = [0, 0];
  const proxies = await Promise.all(tunnels.map((_, index) => localProxy(t, baseUrl, () => tunnels[index]++)));
  const urls = proxies.map((p) => 'http://127.0.0.1:' + p.address().port);
  const runs = await Promise.all([null, ...urls].map((proxyUrl) => run(task({ baseUrl, proxyUrl }))));
  assert.deepEqual(
    runs.map((events) => events.at(-1).type),
    ['complete', 'complete', 'complete']
  );
  assert.deepEqual(tunnels, [1, 1]);
  await new Promise((resolve) => proxies[0].close(resolve));
  const failed = await run(task({ baseUrl, proxyUrl: urls[0] }));
  assert.equal(failed.at(-1).code, 'NETWORK');
  assert.equal(bodies.length, 3);
});
test('鉴权失败、缺正文、预算不足均不重发或补总结，异常详情不出进程', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, n) => {
    if (n === 1) {
      res.writeHead(401, { 'x-request-id': 'test-id', 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'private response detail' } }));
    } else {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n');
    }
  });
  const auth = await run(task({ baseUrl }));
  assert.equal(auth.at(-1).code, 'AUTH');
  assert.doesNotMatch(JSON.stringify(auth), /private response detail/);
  assert.equal(auth.find((e) => e.type === 'receipt').receipt.requestId, 'test-id');
  assert.equal((await run(task({ baseUrl }))).at(-1).code, 'INVALID_OUTPUT');
  assert.equal((await run(task({ baseUrl }, { tokens: 256 }))).at(-1).code, 'BUDGET');
  assert.equal(bodies.length, 2);
});
test('实际 SDK 流式工具回传，步数耗尽只总结一次，推理内容不出进程', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, i) => reply(res, i === 1));
  const events = await run(task({ baseUrl }, { steps: 1 }));
  assert.equal(events.at(-1).text, '声音自然', JSON.stringify(events));
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1].body.tool_choice, 'none');
  assert.match(JSON.stringify(bodies[1].body.messages), /本剧大纲/);
  assert.doesNotMatch(JSON.stringify(events), /隐藏推理/);
  assert.equal(events.find((e) => e.type === 'receipt').receipt.total, 15);
  assert.equal(events.filter((e) => e.phase === 'summary').length, 1);
  assert.deepEqual(
    events.filter((e) => e.type === 'receipt').map((e) => e.receipt.visibleChars),
    [0, 4]
  );
  assert.equal(events.find((e) => e.type === 'receipt').receipt.reasoning, 2);
});
test('工具无依据时禁止空总结', async (t) => {
  const { baseUrl, bodies } = await server(t, (res) => reply(res, true));
  const events = [];
  await executeTask(
    task({ baseUrl }, { steps: 1 }),
    new AbortController().signal,
    (e) => events.push(e),
    async () => ''
  );
  assert.equal(events.at(-1).code, 'BUDGET');
  assert.equal(bodies.length, 1);
});
test('GPT Responses 与 Opus Messages 分别使用原生协议、鉴权和五档思考配置', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, _n, body) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'request-id': 'test-01' });
    const write = (type, fields = {}) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    if (body.model === 'gpt-6.3-astra') {
      const item = { type: 'message', id: 'msg_1', role: 'assistant' };
      write('response.created', { response: { id: 'resp_1', created_at: 1, model: body.model } });
      write('response.output_item.added', { output_index: 0, item });
      write('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: '轻声' });
      write('response.output_item.done', {
        output_index: 0,
        item: { ...item, content: [{ type: 'output_text', text: '轻声', annotations: [] }] },
      });
      write('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
    } else {
      write('message_start', {
        message: {
          type: 'message',
          id: 'msg_1',
          model: body.model,
          role: 'assistant',
          content: [],
          usage: { input_tokens: 8, cache_read_input_tokens: 2, output_tokens: 1 },
        },
      });
      write('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      write('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '轻声' } });
      write('content_block_stop', { index: 0 });
      write('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
      write('message_stop');
    }
    res.end();
  });
  for (const [provider, model] of [
    ['openai', 'gpt-6.3-astra'],
    ['anthropic', 'claude-opus-5-6'],
  ]) {
    for (const effort of [null, 'low', 'medium', 'high', 'xhigh', 'max']) {
      const events = await run({ ...task({ provider, model, baseUrl, effort }), kind: 'voice_prompt' });
      const { body, url, headers } = bodies.at(-1);
      assert.equal(events.at(-1).text, '轻声', provider + JSON.stringify(events));
      assert.equal(events.find((e) => e.type === 'receipt').receipt.total, 15);
      assert.equal(body.stream, true);
      if (provider === 'openai') {
        assert.equal(url, '/v1/responses');
        assert.equal(headers.authorization, 'Bearer fake-key');
        assert.equal(body.store, false);
        assert.equal(body.reasoning?.effort, effort ?? undefined);
      } else {
        assert.equal(url, '/v1/messages');
        assert.equal(headers['x-api-key'], 'fake-key');
        assert.equal(headers.authorization, undefined);
        assert.equal(body.output_config?.effort, effort ?? undefined);
      }
    }
  }
  assert.equal(bodies.length, 12);
});
test('其余六家预设通过隔离 HTTP 流验证请求体与用量，默认与未知档位不注入', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, i, body) => {
    if (!body.contents) return reply(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end(
      'data: ' +
        JSON.stringify({
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '声音自然' }] }, finishReason: 'STOP' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }) +
        '\n\n'
    );
  });
  for (const [provider, model, effort] of [
    ['deepseek', 'deepseek-flash', 'max'],
    ['glm', 'glm-4.5', 'off'],
    ['kimi', 'kimi-k2.5', 'on'],
    ['doubao', 'doubao-seed-2-2-turbo', 'low'],
    ['minimax', 'MiniMax-M1', null],
    ['gemini', 'gemini-2.5-pro', 'medium'],
    ['custom', 'custom', null],
    ['ollama', 'qwen3:14b', null],
  ]) {
    const events = await run({ ...task({ provider, model, baseUrl, effort }), kind: 'voice_prompt' });
    assert.equal(events.at(-1).text, '声音自然', provider + JSON.stringify(events));
    const { body } = bodies.at(-1);
    assert.equal(body.tools, undefined);
    assert.equal(events.find((e) => e.type === 'receipt').receipt.total, 15);
    if (provider === 'gemini') assert.equal(body.generationConfig.thinkingConfig.thinkingBudget, 4096);
    else if (!effort) assert.equal(body.thinking, undefined);
    else if (['off', 'on'].includes(effort))
      assert.equal(body.thinking.type, effort === 'off' ? 'disabled' : 'enabled');
    else assert.equal(body.reasoning_effort, effort);
  }
});
test('结构化请求按预设型号选择输出格式、思考和长度字段，不污染未知型号', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, _i, body) => {
    if (!body.contents) return reply(res);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"candidates":[{"index":0,"content":{"role":"model","parts":[{"text":"{}"}]},"finishReason":"STOP"}]}\n\n');
  });
  for (const provider of ['deepseek', 'glm', 'kimi', 'doubao', 'minimax', 'gemini', 'custom']) {
    const model = MODEL_PRESETS[provider][1] || 'unlisted';
    const events = await run({ ...task({ provider, model, baseUrl, effort: 'low' }), kind: 'story_profile' });
    assert.equal(events.at(-1).type, 'complete', provider + JSON.stringify(events));
    const { body } = bodies.at(-1);
    assert.equal(body.tools, undefined);
    if (provider === 'gemini') {
      assert.equal(body.generationConfig.responseMimeType, 'application/json');
      assert.equal(body.generationConfig.thinkingConfig.thinkingLevel, 'low');
      continue;
    }
    const combined = ['doubao', 'minimax', 'kimi'].includes(provider);
    assert.equal(body.max_completion_tokens, combined ? 12288 : undefined, provider);
    assert.equal(body.max_tokens, combined ? undefined : 12288, provider);
    assert.equal(body.reasoning_effort, provider === 'custom' ? undefined : 'low', provider);
    assert.equal(body.thinking?.type, ['doubao', 'deepseek'].includes(provider) ? 'enabled' : undefined, provider);
    assert.equal(body.response_format?.type, ['custom', 'minimax'].includes(provider) ? undefined : 'json_object', provider);
  }
});
test('模型 ID 或参数被拒绝时不误报网络问题，不重试或泄露响应', async (t) => {
  const statuses = [400, 404, 422];
  const { baseUrl, bodies } = await server(t, (res, n) => {
    res.writeHead(statuses[n-1], { 'Content-Type': 'application/json' });
    res.end('{"error":{"message":"private detail"}}');
  });
  for (const status of statuses) {
    const events = await run(task({ baseUrl }));
    assert.equal(events.at(-1).code, 'CONFIG', String(status));
    assert.doesNotMatch(JSON.stringify(events), /private detail/);
  }
  assert.equal(bodies.length, statuses.length);
});
test('连续读取同一资料立即停止，取消和超时均不补发', async (t) => {
  const { baseUrl, bodies } = await server(t, (res, i) => {
    if (i <= 2) reply(res, true);
  });
  const repeated = await run(task({ baseUrl }));
  assert.equal(repeated.at(-1).code, 'REPEATED_TOOL', JSON.stringify(repeated));
  const timed = await run(task({ baseUrl }, { timeout: 100 }));
  assert.equal(timed.at(-1).code, 'TIMEOUT');
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  assert.equal((await run(task({ baseUrl }), controller.signal)).at(-1).code, 'STOP');
  assert.equal(bodies.length, 4);
});

async function localProxy(t, baseUrl, onConnect) {
  const target = new URL(baseUrl);
  const proxy = createServer();
  proxy.on('connect', (req, client, head) => {
    assert.equal(req.url, target.host);
    onConnect();
    const upstream = connect(Number(target.port), '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    client.on('close', () => upstream.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => proxy.close());

  return proxy;
}

test('逐个预设经过本地代理发送讨论工具声明，响应前停止，未知用量不写零', async (t) => {
  let cancel;
  let connections = 0;
  const { baseUrl, bodies } = await server(t, () => cancel.abort());
  const proxy = await localProxy(t, baseUrl, () => connections++);
  const proxyUrl = 'http://127.0.0.1:' + proxy.address().port;
  for (const [provider, [, model]] of Object.entries(MODEL_PRESETS)) {
    cancel = new AbortController();
    const before = bodies.length;
    const events = await run(
      task({ provider, model: model || 'custom', baseUrl, proxyUrl, effort: null }),
      cancel.signal
    );
    assert.equal(events.at(-1).code, 'STOP', provider + JSON.stringify(events));
    assert.equal(bodies.length, before + 1);
    assert.equal(connections, bodies.length);
    assert.match(JSON.stringify(bodies.at(-1).body.tools), /readWork/, provider);
    const failed = events.find((e) => e.type === 'receipt');
    assert.ok(failed.failed);
    assert.equal(failed.receipt.total, null);
  }
});

test('候选角色直接整理声线并多轮微调，过期正式角色仍拒绝',async t=>{
 const {service,db,children}=fixture(t);
 db.exec("UPDATE works SET outline_md='深海探险',book_rev=1 WHERE id='w'");
 const {workId:_,...input}=request({kind:'voice_prompt',draft:'',preview:'',name:'角色甲',age:'青年',gender:'未指定'});
 for(const draft of ['', '建议']){
   const job=service.run({...input,operationId:randomUUID(),draft,roleDraft:{workId:'w',title:'本剧',profile:'谨慎',evidence:'放慢些',outline:''}},()=>{});
   await tick();
   const child=children.at(-1);
   const context=JSON.parse(child.messages[0].context);
   assert.equal(context.角色.profile,'谨慎');
   assert.equal(context.角色.evidence,'放慢些');
   assert.equal(context.故事档案,'深海探险');
   assert.equal(context.当前描述,draft);
   child.send(begin,receipt,complete);
   assert.equal((await job).state,'succeeded');
 }
 assert.equal(db.prepare("select count(*) as n from characters where work_id='w'").get().n,1);
 const gone=await service.run({...input,character:{workId:'w',id:'deleted'}},()=>{});
 assert.equal(gone.state,'stale');
 assert.equal(children.length,2);
});
