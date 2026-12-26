import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const undici = require('undici');
const { qwenTransport } = require('../../dist/modules/voices/qwen.js');
const config = { workspaceId: 'ws-test', proxyUrl: null, apiKey: 'local-test' };

// 只替换目的地址，沿用应用的实际 Undici 调度器、信号与响应体读取逻辑。
const serve = async (t, handler) => {
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const request = undici.request;
  const options = [];
  t.mock.method(undici, 'request', (_url, opts) => {
    options.push(opts);
    return request('http://127.0.0.1:' + server.address().port + '/' + JSON.parse(opts.body).scenario, opts);
  });
  return options;
};

it('A2 人声等待响应头由总期限控制，试听、音效、音色设计仍用原期限', async (t) => {
  const long = process.env.FOLEY_TEST_LONG_HEADERS === '1';
  const opts = await serve(t, (req, res) => {
    req.resume();
    const stream = req.url === '/stream';
    const stalled = req.url === '/stall';
    if (stream || stalled) res.write(' ');
    const interval = stream ? setInterval(() => res.write(' '), long ? 32_000 : 8) : null;
    const delay = req.url === '/vocal' || stream ? 197_000 : 105_000;
    const timer = setTimeout(() => res.end('{"ok":true}'), long ? delay : 30);
    res.once('close', () => {
      clearTimeout(timer);
      if (interval) clearInterval(interval);
    });
  });
  let headers = 0;
  const recording = { purpose: 'recording', onHeaders: () => headers++ };
  const send = (scenario, action = 'SpeechSynthesizer', options = recording) =>
    qwenTransport.post(config, action, { scenario }, AbortSignal.timeout(600_000), options);
  const [vocal, other, design, stream, stall] = await Promise.allSettled([
    send('vocal'),
    send('other', 'SpeechSynthesizer', null),
    send('design', 'customization', null),
    send('stream'),
    send('stall'),
  ]);
  assert.equal(stream.status, 'fulfilled');
  if (long) assert.equal(stall.reason?.code, 'UND_ERR_BODY_TIMEOUT');
  else assert.equal(stall.status, 'fulfilled');
  assert.equal(vocal.status, 'fulfilled');
  assert.equal(vocal.value.body.ok, true);
  assert.equal(headers, 3);
  assert.deepEqual(
    opts.map((item) => item.headersTimeout),
    [0, 95_000, 95_000, 0, 0]
  );
  assert.ok(opts.every((item) => item.bodyTimeout === 95_000 && item.idempotent === false));
  for (const otherRequest of [other, design]) {
    if (long) assert.equal(otherRequest.reason?.code, 'UND_ERR_HEADERS_TIMEOUT');
    else assert.equal(otherRequest.status, 'fulfilled');
  }
});
