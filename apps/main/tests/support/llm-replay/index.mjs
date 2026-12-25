/**
 * FoleyStage 无密钥 LLM 离线回放支撑（参考 deepseek-harness llm-replay 设计，轻量化适配 Vercel AI SDK SSE）。
 * 支持：
 * - 从脱敏 transcript.jsonl 逐条加载模型流式回放步骤（thinking / text-delta / tool-call / usage / finishReason）
 * - 可选 replay.override.json 伴随覆盖（整段替换或 { patches: [{ at, entry }] } 精准注入 throw / truncate / hang）
 * - {{fromRequest:<regex>}} 动态占位符，从当前 live 请求文本提取最后一次匹配（如随机 ID 或行号）
 * - 严格 assertConsumed() 核验调用次数与预期完全一致，防止多发或漏发模型请求
 */
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const FROM_REQUEST_OPEN = '{{fromRequest:';
const FROM_REQUEST_CLOSE = '}}';

const collectStrings = (value, out) => {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const item of Object.values(value)) collectStrings(item, out);
  }
};

const resolveFromRequest = (pattern, corpus) => {
  const regex = new RegExp(pattern, 'g');
  let last;
  for (const match of corpus.matchAll(regex)) last = match;
  if (!last) {
    throw new Error(`llm-replay: fromRequest pattern ${JSON.stringify(pattern)} matched nothing in live request`);
  }
  return last[1] ?? last[0];
};

const substituteString = (text, corpus) => {
  let result = '';
  let cursor = 0;
  while (true) {
    const open = text.indexOf(FROM_REQUEST_OPEN, cursor);
    if (open === -1) return result + text.slice(cursor);
    let close = text.indexOf(FROM_REQUEST_CLOSE, open + FROM_REQUEST_OPEN.length);
    if (close === -1) {
      throw new Error(`llm-replay: unterminated fromRequest placeholder in ${JSON.stringify(text)}`);
    }
    while (text[close + FROM_REQUEST_CLOSE.length] === '}') close += 1;
    const pattern = text.slice(open + FROM_REQUEST_OPEN.length, close);
    result += text.slice(cursor, open) + resolveFromRequest(pattern, corpus);
    cursor = close + FROM_REQUEST_CLOSE.length;
  }
};

const substituteDeep = (value, corpus) => {
  if (typeof value === 'string') {
    return value.includes(FROM_REQUEST_OPEN) ? substituteString(value, corpus) : value;
  }
  if (Array.isArray(value)) return value.map((item) => substituteDeep(item, corpus));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substituteDeep(v, corpus)]));
  }
  return value;
};

/**
 * 解析脱敏 JSONL 回放脚本。每行一条 ReplayEntry：
 * { kind: 'chunks', thinking?: string[], deltas?: string[], json?: object, toolCalls?: [...], usage?: { prompt_tokens, completion_tokens, total_tokens } | null, finishReason?: 'stop'|'length'|'tool_calls', paceMs?: number }
 * { kind: 'throw', status: number, body?: object, message?: string }
 * { kind: 'truncate', deltas: string[], usage?: object }
 * { kind: 'hang', thinking?: string[], deltas?: string[] }
 */
export const parseTranscriptJsonl = (text) => {
  const entries = [];
  for (const [idx, line] of text.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`llm-replay: invalid JSON on line ${idx + 1}: ${error.message}`, { cause: error });
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`llm-replay: line ${idx + 1} must be a JSON object`);
    }
    entries.push(parsed);
  }
  return entries;
};

/**
 * 从 fixture 目录加载 transcript.jsonl 及可选的 replay.override.json。
 */
export const loadReplayFixture = (fixtureDir) => {
  const transcriptPath = path.join(fixtureDir, 'transcript.jsonl');
  const overridePath = path.join(fixtureDir, 'replay.override.json');
  const baseEntries = existsSync(transcriptPath)
    ? parseTranscriptJsonl(readFileSync(transcriptPath, 'utf8'))
    : [];
  if (!existsSync(overridePath)) {
    if (!baseEntries.length) throw new Error(`llm-replay: empty or missing fixture at ${fixtureDir}`);
    return baseEntries;
  }
  const override = JSON.parse(readFileSync(overridePath, 'utf8'));
  if (Array.isArray(override)) return override;
  if (!override || typeof override !== 'object' || !Array.isArray(override.patches)) {
    throw new Error(`llm-replay: invalid override format at ${overridePath}`);
  }
  const entries = [...baseEntries];
  for (const patch of override.patches) {
    if (typeof patch.at !== 'number' || patch.at < 0 || patch.at > entries.length) {
      throw new Error(`llm-replay: patch index ${patch.at} out of range (length=${entries.length})`);
    }
    entries[patch.at] = patch.entry;
  }
  return entries;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const writeSseChunk = (res, payload) => {
  if (!res.writableEnded && !res.destroyed) {
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
  }
};

/**
 * 启动兼容 OpenAI Chat Completions SSE 的本地无密钥离线回放服务。
 */
export const startLlmReplayServer = async (options) => {
  const entries = options.fixtureDir ? loadReplayFixture(options.fixtureDir) : [...(options.entries ?? [])];
  const defaultPaceMs = options.paceMs ?? 0;
  const requests = [];
  let cursor = 0;
  let unexpectedCalls = 0;
  const openHangResponses = new Set();

  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rawBody = Buffer.concat(chunks).toString('utf8');
    let body;
    try {
      body = rawBody ? JSON.parse(rawBody) : {};
    } catch {
      body = { rawBody };
    }
    const callIndex = cursor;
    cursor += 1;
    requests.push({
      index: callIndex,
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    if (callIndex >= entries.length) {
      unexpectedCalls += 1;
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: { message: `llm-replay: unexpected call #${callIndex} (script has ${entries.length} entries)` },
        })
      );
      return;
    }

    const rawEntry = entries[callIndex];
    const corpusParts = [];
    collectStrings(body.messages ?? body, corpusParts);
    const entry = substituteDeep(rawEntry, corpusParts.join('\n'));
    const paceMs = entry.paceMs ?? defaultPaceMs;

    if (entry.kind === 'throw') {
      const status = entry.status ?? 500;
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(entry.body ?? { error: { message: entry.message ?? `Injected HTTP ${status}` } }));
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'x-request-id': entry.requestId ?? `replay-req-${callIndex + 1}`,
    });

    const id = `chatcmpl-replay-${callIndex + 1}`;
    const model = body.model ?? 'replay-model';

    if (Array.isArray(entry.thinking)) {
      for (const reasoning of entry.thinking) {
        if (paceMs > 0) await sleep(paceMs);
        writeSseChunk(res, {
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }],
        });
      }
    }

    const deltas =
      Array.isArray(entry.deltas) && entry.deltas.length
        ? entry.deltas
        : entry.json !== undefined
          ? [JSON.stringify(entry.json)]
          : [];

    for (const text of deltas) {
      if (paceMs > 0) await sleep(paceMs);
      writeSseChunk(res, {
        id,
        object: 'chat.completion.chunk',
        model,
        choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
      });
    }

    if (entry.kind === 'hang') {
      openHangResponses.add(res);
      req.on('close', () => {
        openHangResponses.delete(res);
      });
      options.onHangReady?.(callIndex);
      return;
    }

    if (Array.isArray(entry.toolCalls) && entry.toolCalls.length > 0) {
      for (let i = 0; i < entry.toolCalls.length; i++) {
        const tc = entry.toolCalls[i];
        writeSseChunk(res, {
          id,
          object: 'chat.completion.chunk',
          model,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: i,
                    id: tc.id ?? `call_${callIndex}_${i}`,
                    type: 'function',
                    function: {
                      name: tc.name,
                      arguments: typeof tc.arguments === 'string' ? tc.arguments : JSON.stringify(tc.arguments ?? {}),
                    },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
    }

    const finishReason =
      entry.kind === 'truncate'
        ? 'length'
        : entry.finishReason ?? (Array.isArray(entry.toolCalls) && entry.toolCalls.length ? 'tool_calls' : 'stop');

    writeSseChunk(res, {
      id,
      object: 'chat.completion.chunk',
      model,
      choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      ...(entry.usage !== undefined && entry.usage !== null ? { usage: entry.usage } : {}),
    });

    if (!res.writableEnded && !res.destroyed) {
      res.write('data: [DONE]\n\n');
      res.end();
    }
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;

  return {
    baseUrl,
    requests,
    assertConsumed() {
      if (unexpectedCalls > 0) {
        throw new Error(
          `llm-replay: received ${unexpectedCalls} unexpected extra call(s) (expected ${entries.length}, actual ${cursor})`
        );
      }
      if (cursor !== entries.length) {
        throw new Error(`llm-replay: fixture under-consumed (consumed ${cursor} of ${entries.length} entries)`);
      }
    },
    async close() {
      for (const res of openHangResponses) {
        try {
          res.destroy();
        } catch {
          /* 忽略 */
        }
      }
      openHangResponses.clear();
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
};

/**
 * 进程内运行 executeTask 的测试替身 Worker 启动器，避免单测中反复拉起真实 Electron UtilityProcess。
 */
export const createInProcessAgentWorker = () => {
  const { executeTask } = require('../../../dist/agent/runtime/execute.js');
  return () => {
    const emitter = new EventEmitter();
    const controller = new AbortController();
    const pendingReads = new Map();
    let seq = 0;

    emitter.kill = () => controller.abort();
    emitter.postMessage = (cmd) => {
      if (cmd.type === 'stop') {
        controller.abort();
        return;
      }
      if (cmd.type === 'data') {
        const resolver = pendingReads.get(cmd.seq);
        if (resolver) {
          pendingReads.delete(cmd.seq);
          resolver(cmd.content);
        }
        return;
      }
      if (cmd.type === 'start') {
        const read = (input, signal) =>
          new Promise((resolve, reject) => {
            signal.throwIfAborted();
            const currentSeq = ++seq;
            const onAbort = () => {
              pendingReads.delete(currentSeq);
              reject(signal.reason);
            };
            signal.addEventListener('abort', onAbort, { once: true });
            pendingReads.set(currentSeq, (content) => {
              signal.removeEventListener('abort', onAbort);
              resolve(content);
            });
            emitter.emit('message', { type: 'read', seq: currentSeq, input });
          });

        void executeTask(
          cmd,
          controller.signal,
          (ev) => emitter.emit('message', ev),
          read
        ).catch(() => {
          emitter.emit('message', { type: 'error', code: 'NETWORK' });
        });
      }
    };

    return emitter;
  };
};
