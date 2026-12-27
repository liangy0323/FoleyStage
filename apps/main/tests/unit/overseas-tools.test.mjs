import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executeTask } from '../../dist/agent/runtime/execute.js';

const args = { section: 'outline', page: 0 };
const signature = 'c2lnbmVkLWZpeHR1cmU=';
const evidence = '内部大纲片段';
const answer = '可以提前铺垫。';
const key = 'offline-fixture-key';

// 只替换 fetch。工具参数解析、执行和第二轮请求的序列化均走项目实际 SDK。
async function run(t, provider, model, path, reply) {
  const requests = [];
  const events = [];
  const reads = [];
  const baseUrl = 'https://offline.invalid/' + (provider === 'gemini' ? 'v1beta' : 'v1');
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    requests.push({ url: String(url), headers: new Headers(init.headers), body: JSON.parse(init.body) });
    const frames = [];
    const send = (type, data) => {
      const event = type ? 'event: ' + type + '\n' : '';
      frames.push(event + 'data: ' + JSON.stringify(type ? { type, ...data } : data) + '\n\n');
    };
    reply(send, requests.length === 1, model);
    return new Response(frames.join(''), { headers: { 'content-type': 'text/event-stream' } });
  });
  await executeTask(
    {
      type: 'start',
      kind: 'discussion',
      context: '讨论开场',
      connection: { provider, model, baseUrl, effort: null, apiKey: key, proxyUrl: null },
      budget: { steps: 1, tools: 1, timeout: 5000, tokens: 96000 },
    },
    new AbortController().signal,
    (event) => events.push(event),
    async (input) => {
      reads.push(input);
      return evidence;
    }
  );
  assert.deepEqual(reads, [args]);
  assert.equal(requests.length, 2);
  for (const { url, headers } of requests) {
    assert.equal(url, baseUrl + path);
    assert.equal(headers.get('authorization'), provider === 'openai' ? 'Bearer ' + key : null);
    assert.equal(headers.get('x-api-key'), provider === 'anthropic' ? key : null);
    assert.equal(headers.get('x-goog-api-key'), provider === 'gemini' ? key : null);
    if (provider === 'anthropic') assert.equal(headers.get('anthropic-version'), '2023-06-01');
  }
  assert.deepEqual(
    events.filter((e) => e.type === 'begin').map((e) => e.phase),
    ['model', 'summary']
  );
  assert.deepEqual(events.at(-1), { type: 'complete', text: answer });
  for (const hidden of [key, signature, evidence, '隐藏推理']) assert.ok(!JSON.stringify(events).includes(hidden));
  return requests[1].body;
}

test('OpenAI 无状态 Responses 保留加密推理与原调用编号', async (t) => {
  const body = await run(t, 'openai', 'gpt-6.3-astra', '/responses', (send, first, model) => {
    send('response.created', { response: { id: 'resp_1', created_at: 1, model } });
    if (first) {
      const item = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: signature };
      send('response.output_item.added', { output_index: 0, item });
      send('response.output_item.done', { output_index: 0, item });
      const call = { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'readWork', arguments: '' };
      send('response.output_item.added', { output_index: 1, item: call });
      send('response.function_call_arguments.delta', {
        item_id: call.id,
        output_index: 1,
        delta: JSON.stringify(args),
      });
      send('response.output_item.done', {
        output_index: 1,
        item: { ...call, status: 'completed', arguments: JSON.stringify(args) },
      });
    } else {
      for (const [index, phase] of ['commentary', 'final_answer'].entries()) {
        const item = { type: 'message', id: 'msg_' + index, role: 'assistant', phase };
        const text = index ? answer : '我先看看。';
        send('response.output_item.added', { output_index: index, item });
        send('response.output_text.delta', { item_id: item.id, output_index: index, content_index: 0, delta: text });
        send('response.output_item.done', {
          output_index: index,
          item: { ...item, content: [{ type: 'output_text', text, annotations: [] }] },
        });
      }
    }
    send('response.completed', { response: { usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } });
  });
  assert.equal(body.store, false);
  assert.equal(body.tool_choice, 'none');
  assert.equal(body.input.find((i) => i.type === 'reasoning')?.encrypted_content, signature);
  assert.deepEqual(body.input.at(-1), { type: 'function_call_output', call_id: 'call_1', output: evidence });
});

test('Claude Messages 回传思考块签名与匹配的 tool_result', async (t) => {
  const body = await run(t, 'anthropic', 'claude-opus-5-6', '/messages', (send, first, model) => {
    send('message_start', {
      message: {
        type: 'message',
        id: 'msg_1',
        model,
        role: 'assistant',
        content: [],
        usage: { input_tokens: 10, output_tokens: 1 },
      },
    });
    const block = (index, content_block, ...deltas) => {
      send('content_block_start', { index, content_block });
      for (const delta of deltas) send('content_block_delta', { index, delta });
      send('content_block_stop', { index });
    };
    if (first) {
      block(
        0,
        { type: 'thinking', thinking: '' },
        { type: 'thinking_delta', thinking: '隐藏推理' },
        { type: 'signature_delta', signature }
      );
      block(
        1,
        { type: 'tool_use', id: 'tu_1', name: 'readWork', input: {} },
        { type: 'input_json_delta', partial_json: JSON.stringify(args) }
      );
    } else block(0, { type: 'text', text: '' }, { type: 'text_delta', text: answer });
    send('message_delta', {
      delta: { stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null },
      usage: { output_tokens: 5 },
    });
    send('message_stop');
  });
  assert.equal(body.tool_choice.type, 'none');
  assert.equal(body.messages.at(-2).content[0].signature, signature);
  assert.deepEqual(body.messages.at(-1).content[0], { type: 'tool_result', tool_use_id: 'tu_1', content: evidence });
});

test('Gemini 原生流保留 thoughtSignature 与对应的 functionResponse', async (t) => {
  const model = 'gemini-3.8-flash';
  const path = '/models/' + model + ':streamGenerateContent?alt=sse';
  const body = await run(t, 'gemini', model, path, (send, first) => {
    const parts = first
      ? [{ functionCall: { name: 'readWork', args }, thoughtSignature: signature }]
      : [{ text: answer }];
    send(null, {
      candidates: [{ index: 0, content: { role: 'model', parts }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 8, totalTokenCount: 23 },
    });
  });
  assert.equal(body.toolConfig.functionCallingConfig.mode, 'NONE');
  const call = body.contents.at(-2).parts[0];
  const result = body.contents.at(-1).parts[0].functionResponse;
  assert.equal(call.thoughtSignature, signature);
  assert.equal(result.name, 'readWork');
  assert.equal(result.id, call.functionCall.id);
  assert.equal(result.response.content, evidence);
});
