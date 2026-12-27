import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MODEL_PRESETS } from '@foleystage/shared';
import { executeTask } from '../../dist/agent/runtime/execute.js';

// 只替换 HTTP 响应，保留实际 SDK 的流解析、工具执行、历史消息和总结请求。
const reads = [
  { section: 'outline', page: 0 },
  { section: 'cast', page: 0 },
];
const answer = '先让旁白交代时间。';
function stream(turn) {
  const args = reads[turn];
  const chunk = (delta, finish_reason = null) => {
    const data = { choices: [{ index: 0, delta, finish_reason }] };
    if (finish_reason) data.usage = { prompt_tokens: 12, completion_tokens: 7, total_tokens: 19 };
    return 'data: ' + JSON.stringify(data) + '\n\n';
  };
  let frames = chunk({ role: 'assistant', reasoning_content: '隐藏推理' + turn });
  if (args) {
    const call = {
      index: 0,
      id: 'call-' + turn,
      type: 'function',
      function: { name: 'readWork', arguments: JSON.stringify(args) },
    };
    frames += chunk({ content: '先核对资料' + turn });
    frames += chunk({ tool_calls: [call] }, 'tool_calls');
  } else frames += chunk({ content: answer }, 'stop');
  return new Response(frames + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } });
}

for (const provider of ['deepseek', 'kimi', 'doubao', 'glm', 'minimax', 'custom']) {
  const model = provider === 'custom' ? 'offline-model' : MODEL_PRESETS[provider][1];
  test(`${provider} ${model} 连续查阅两次，末步前导文字不替代总结`, async (t) => {
    const requests = [],
      events = [],
      inputs = [];
    const baseUrl = 'https://offline.invalid/v1';
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      requests.push({ url: String(url), body: JSON.parse(init.body) });
      return stream(requests.length - 1);
    });
    await executeTask(
      {
        type: 'start',
        kind: 'discussion',
        context: '讨论开场',
        connection: { provider, model, baseUrl, effort: null, apiKey: 'offline-only', proxyUrl: null },
        budget: { steps: 2, tools: 2, tokens: 96000, timeout: 5000 },
      },
      new AbortController().signal,
      (event) => events.push(event),
      async (input) => {
        inputs.push(input);
        return '内部档案' + input.section;
      }
    );
    assert.deepEqual(inputs, reads);
    assert.equal(requests.length, 3);
    for (const [i, { url, body }] of requests.entries()) {
      assert.equal(url, baseUrl + '/chat/completions');
      assert.equal(body.model, model);
      if (i < 2) assert.equal(body.tools[0].function.name, 'readWork');
      const history = body.messages.filter((m) => m.role === 'assistant' || m.role === 'tool');
      assert.equal(history.length, i * 2);
      for (let n = 0; n < i; n++) {
        const assistant = history[n * 2],
          tool = history[n * 2 + 1];
        assert.equal(assistant.reasoning_content, '隐藏推理' + n);
        assert.equal(assistant.content, '先核对资料' + n);
        assert.equal(assistant.tool_calls[0].id, 'call-' + n);
        assert.equal(tool.tool_call_id, 'call-' + n);
        assert.equal(tool.content, '内部档案' + reads[n].section);
      }
    }
    const summary = requests[2].body;
    if (provider === 'glm') {
      assert.ok(!Object.hasOwn(summary, 'tools'));
      assert.ok(!Object.hasOwn(summary, 'tool_choice'));
    } else assert.equal(summary.tool_choice, 'none');
    assert.deepEqual(
      events.filter((e) => e.type === 'begin').map((e) => e.phase),
      ['model', 'model', 'summary']
    );
    assert.deepEqual(events.at(-1), { type: 'complete', text: answer });
    assert.doesNotMatch(JSON.stringify(events), /隐藏推理|内部档案|offline-only/);
  });
}
