import { executeTask } from './execute';
import { commandSchema } from './protocol';
import type { AgentEvent, ReadInput } from '@/types';

/**
 * 每个子进程只接收一次凭据。工具在主进程校验范围并读取，取消时同时唤醒等待者。
 */
const port = process.parentPort;
const controller = new AbortController();
let started = false;
let sequence = 0;
const send = (event: AgentEvent): void => port.postMessage(event);
const pending = new Map<number, (content: string) => void>();
const read = (input: ReadInput, signal: AbortSignal): Promise<string> =>
  new Promise<string>((resolve, reject) => {
    signal.throwIfAborted();
    const seq = ++sequence;
    const cancel = (): void => {
      pending.delete(seq);
      reject(signal.reason);
    };
    signal.addEventListener('abort', cancel, { once: true });
    pending.set(seq, (content) => {
      signal.removeEventListener('abort', cancel);
      pending.delete(seq);
      resolve(content);
    });
    send({ type: 'read', seq, input });
  });

port.on('message', ({ data }) => {
  const parsed = commandSchema.safeParse(data);
  if (!parsed.success) return send({ type: 'error', code: 'INVALID_OUTPUT' });
  const cmd = parsed.data;
  if (cmd.type === 'stop') return controller.abort();
  if (cmd.type === 'data') return pending.get(cmd.seq)?.(cmd.content);
  if (started) return;
  started = true;
  void executeTask(cmd, controller.signal, send, read).catch(() => send({ type: 'error', code: 'NETWORK' }));
});
