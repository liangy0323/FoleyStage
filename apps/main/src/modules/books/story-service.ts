import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { formatStoryProfile } from '@foleystage/shared';
import type {
  AgentUsage,
  ResearchBookInput,
  ResearchBookResult,
  StoryAcceptInput,
  StoryDiscussInput,
  StoryDiscussResult,
  StoryStopInput,
  WorkDetail,
  WorkStoryMessage,
} from '@foleystage/shared';
import { buildBookResearchContext, buildStoryOutlineContext } from '@/agent/context';
import {
  bookResearchOutputSchema,
  extractJsonObject,
  storyOutlineOutputSchema,
  storyProfilePromptSpec,
} from '@/agent/prompts';
import { eventSchema } from '@/agent/runtime/protocol';
import { transaction } from '@/infrastructure/database';
import { taskStatus } from '@/infrastructure/jobs';
import { logDiagnostic } from '@/infrastructure/logging';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { getWorkDetail } from '@/modules/works/repository';
import { rootOf, WorkError } from '@/modules/works/shared';
import type { AgentTask, ChatConnection, ContextMeta, Receipt, WorkerLike } from '@/types';
import { syncWorkBookMdCopy } from './archive';
import { lookupPublishedBook } from './search';

const idSchema = z.string().trim().min(1).max(160);

const researchBookSchema = z.strictObject({
  lookupOnly: z.boolean().optional(),
  manuscript: z
    .strictObject({
      text: z.string().min(1).max(30000),
      fromLookup: z.boolean().optional(),
      outline: z.string().max(36000),
      part: z.int().positive(),
      total: z.int().positive(),
    })
    .optional(),
  operationId: idSchema,
  title: z.string().trim().min(1, '请先填写作品名称。').max(120),
  author: z.string().trim().min(1, '请先补充作者姓名，避免搜到同名作品。').max(120),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const storyDiscussSchema = z.strictObject({
  operationId: idSchema,
  workId: idSchema,
  baseBookRev: z.number().int().min(0),
  request: z.string().trim().min(1, '请输入想与 AI 编剧讨论或调整的内容。').max(4000),
  currentDraftMd: z.string().max(200_000).nullish(),
  providerId: idSchema.optional(),
  model: idSchema.optional(),
  effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
});

const storyStopSchema = z.strictObject({
  workId: idSchema,
  operationId: idSchema.optional(),
});

const storyAcceptSchema = z.strictObject({
  workId: idSchema,
  baseBookRev: z.number().int().min(0),
  outlineMd: z.string().trim().min(1, '故事档案内容不能为空。').max(200_000),
});

const emptyUsage = (): AgentUsage => ({ knownTokens: 0, missing: 0, calls: 0, tools: 0 });

type BookModelError = 'CONFIG' | 'AUTH' | 'LIMIT' | 'NETWORK' | 'TIMEOUT' | 'INVALID_OUTPUT' | 'STOP' | 'BUDGET';

const runSingleWorkerJson = (
  launchWorker: () => WorkerLike,
  connection: ChatConnection,
  kind: 'research' | 'story' | 'story_profile',
  context: string,
  signal: AbortSignal,
  timeoutMs: number,
  options?: { promptVersion?: string; contextMeta?: ContextMeta }
): Promise<
  | { ok: true; text: string; receipt: Receipt; firstResponseMs: number | null; totalMs: number }
  | {
      ok: false;
      code: BookModelError;
      firstResponseMs: number | null;
      totalMs: number;
    }
> =>
  new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let firstResponseMs: number | null = null;
    let firstTextMs: number | null = null;
    let lastReceipt: Receipt = { input: null, output: null, total: null, requestId: null };
    const finish = (
      outcome:
        | { ok: true; text: string; receipt: Receipt }
        | { ok: false; code: BookModelError }
    ) => {
      if (settled) return;
      settled = true;
      const totalMs = Math.max(0, Date.now() - startedAt);
      signal.removeEventListener('abort', onAbort);
      try {
        worker.kill();
      } catch {
        /* 忽略已退出进程 */
      }
      logDiagnostic('agent', `worker:${kind}:${outcome.ok ? 'ok' : outcome.code}`, {
        durationMs: totalMs,
        meta: {
          kind,
          provider: connection.provider,
          model: connection.model,
          promptVersion: options?.promptVersion ?? null,
          firstResponseMs,
          firstTextMs,
          effort: connection.effort ?? 'default',
          providerRequestId: lastReceipt.requestId,
          finalBytes: options?.contextMeta?.finalBytes ?? Buffer.byteLength(context, 'utf8'),
          trimmed: options?.contextMeta?.trimmedSections.join(',') ?? '',
          totalTokens: outcome.ok ? outcome.receipt.total : null,
          errorCode: outcome.ok ? null : outcome.code,
        },
      });
      resolve({ ...outcome, firstResponseMs, totalMs });
    };

    const worker = launchWorker();
    const onAbort = () => {
      try {
        worker.postMessage({ type: 'stop' });
      } catch {
        /* 忽略 */
      }
      finish({ ok: false, code: 'STOP' });
    };
    if (signal.aborted) {
      finish({ ok: false, code: 'STOP' });
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });

    let nextUpdate = 0;
    worker.on('message', (raw) => {
      if (settled) return;
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success) return;
      const ev = parsed.data;
      if (ev.type === 'thinking') {
        firstResponseMs ??= Math.max(0, Date.now() - startedAt);
        taskStatus('模型正在分析资料');
      }
      if (ev.type === 'delta') {
        firstTextMs ??= Math.max(0, Date.now() - startedAt);
        firstResponseMs ??= Math.max(0, Date.now() - startedAt);
        if (Date.now() >= nextUpdate) {
          taskStatus(
            kind === 'story_profile'
              ? '正在梳理故事和人物关系'
              : kind === 'research'
                ? '正在整理故事档案'
                : '正在生成大纲建议，尚未采纳'
          );
          nextUpdate = Date.now() + 500;
        }
      }
      if (ev.type === 'receipt') {
        lastReceipt = ev.receipt;
      } else if (ev.type === 'complete') {
        taskStatus('正在核对建议');
        finish({ ok: true, text: ev.text, receipt: lastReceipt });
      } else if (ev.type === 'error') {
        const mapped = ev.code === 'REPEATED_TOOL' ? 'INVALID_OUTPUT' : ev.code;
        finish({ ok: false, code: mapped });
      }
    });
    worker.once('error', () => finish({ ok: false, code: 'NETWORK' }));
    worker.once('exit', () => {
      if (!settled) finish({ ok: false, code: signal.aborted ? 'STOP' : 'NETWORK' });
    });

    const task: AgentTask = {
      type: 'start',
      connection: {
        provider: connection.provider,
        model: connection.model,
        effort: connection.effort,
        baseUrl: connection.baseUrl,
        apiKey: connection.apiKey,
        proxyUrl: connection.proxyUrl,
      },
      kind,
      ...(options?.promptVersion ? { promptVersion: options.promptVersion } : {}),
      context,
      budget: {
        steps: 1,
        tools: 0,
        tokens: kind === 'research' ? 32000 : kind === 'story_profile' ? 200000 : 96000,
        timeout: timeoutMs,
      },
    };
    worker.postMessage(task);
  });

/**
 * 创建联网查书与故事档案 AI 编剧子服务（仅按需在主进程内部实例化）。
 */
export const createStoryAndResearchService = (
  db: DatabaseSync,
  deps: {
    lookupBook?: typeof lookupPublishedBook;
    settings?: Pick<SettingsService, 'chatConnection'>;
    launchWorker?: () => WorkerLike;
  }
): {
  stopByWork: (workId: string) => void;
  researchBook: (rawInput: ResearchBookInput) => Promise<ResearchBookResult>;
  storyHistory: (workId: string) => WorkStoryMessage[];
  storyDiscuss: (rawInput: StoryDiscussInput) => Promise<StoryDiscussResult>;
  storyStop: (rawInput: StoryStopInput) => boolean;
  storyAccept: (rawInput: StoryAcceptInput) => Promise<WorkDetail>;
} => {
  const activeStory = new Map<string, { workId: string; operationId: string; controller: AbortController }>();

  const errorMessage = (code: string): string => {
    switch (code) {
      case 'CONFIG':
        return '模型拒绝了请求，请核对模型 ID、接口地址和支持的参数。';
      case 'AUTH':
        return '当前聊天模型鉴权失败，请检查设置中的 API Key 与接口地址。';
      case 'BUDGET':
        return '本次资料或模型回复过长，请精简已有大纲或改用选段整理。原有内容已保留。';
      case 'LIMIT':
        return '当前模型服务限流或额度不足，请稍后重试。';
      case 'TIMEOUT':
        return '模型响应超时，请稍后重试。';
      case 'STOP':
        return '已停止本次生成，原有内容保持不变。';
      case 'INVALID_OUTPUT':
        return '模型返回格式未通过校验，原有内容未变动，请重试。';
      default:
        return '连接聊天模型服务失败，请检查网络或代理设置后重试。';
    }
  };

  return {
    stopByWork(workId: string): void {
      const running = activeStory.get(workId);
      if (running) running.controller.abort();
    },

    async researchBook(rawInput: ResearchBookInput): Promise<ResearchBookResult> {
      const parsed = researchBookSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'VALIDATION',
          message: parsed.error.issues[0]?.message || '请填写作品名称和作者后再搜索。',
        };
      }
      const input = parsed.data;
      if (input.lookupOnly && input.manuscript)
        return { ok: false, code: 'VALIDATION', message: '联网查书不能携带原稿。' };
      if (!deps.settings || !deps.launchWorker) {
        return { ok: false, code: 'CONFIG', message: '尚未初始化模型服务，请前往设置配置聊天模型。' };
      }

      let config: ChatConnection;
      try {
        config = await deps.settings.chatConnection(input.providerId);
      } catch (error) {
        return {
          ok: false,
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置聊天模型，请前往设置配置后重试。',
        };
      }
      if (!config.configured) {
        return { ok: false, code: 'CONFIG', message: '尚未配置聊天模型密钥，请前往设置配置后重试。' };
      }

      if (input.manuscript) {
        const { text, outline, part, total } = input.manuscript;
        const context = storyProfilePromptSpec.formatUserInput({
          workTitle: input.title,
          author: input.author,
          currentOutlineMd: outline,
          source: { part, total, text },
        });
        if (part > total || context.length > 128000)
          return { ok: false, code: 'VALIDATION', message: '单次资料过长，请精简大纲后重试。' };
        // 查书已提供公开简介，只需抽取事实。长篇原稿与作者显式设置仍按原档位处理。
        const fastLookup = input.manuscript.fromLookup && config.provider === 'doubao' &&
          config.effort === null && config.capability.levels.includes('off');
        const result = await runSingleWorkerJson(
          deps.launchWorker,
          fastLookup ? { ...config, effort: 'off' } : config,
          'story_profile',
          context,
          new AbortController().signal,
          120000
        );
        if (!result.ok)
          return {
            ok: false,
            code: result.code,
            message: errorMessage(result.code),
          };
        const parsed = storyProfilePromptSpec.validateOutput(result.text);
        if (!parsed.ok) return { ok: false, code: 'INVALID_OUTPUT', message: parsed.error };
        const { profile, review } = parsed.data;
        const outlineMd = formatStoryProfile(profile);
        if (!outlineMd || outlineMd.length > 36000)
          return {
            ok: false,
            code: 'INVALID_OUTPUT',
            message: '本次档案为空或过长，请缩短资料后再试。原有内容已保留。',
          };
        return {
          ok: true,
          found: true,
          outlineMd,
          profile,
          summary: profile.summary,
          sourceNote: review,
          usage: {
            knownTokens: result.receipt.total ?? 0,
            missing: result.receipt.total === null ? 1 : 0,
            calls: 1,
            tools: 0,
          },
        };
      }
      let evidence;
      try {
        evidence = await (deps.lookupBook ?? lookupPublishedBook)(input.title, input.author, config.proxyUrl);
      } catch (error) {
        const partial = error instanceof Error && error.message === 'BOOK_SEARCH_PARTIAL';
        return {
          ok: false,
          code: 'NETWORK',
          message: partial
            ? '部分书目来源暂时无法访问，已查到的结果没有匹配项。请重试或从原稿整理。'
            : '全部书目来源暂时无法访问，请检查网络后重试或从原稿整理。',
        };
      }
      if (!evidence)
        return {
          ok: true,
          found: false,
          summary: '',
          outlineMd: '',
          sourceNote: '未查到书名与作者均匹配且有简介的公开书目，可直接导入原稿。',
          usage: { knownTokens: 0, missing: 0, calls: 0, tools: 0 },
        };
      // 创建页只需证据，命中后直接调用一次 story_profile，避免先写一版 Markdown 再解析。
      if (input.lookupOnly)
        return {
          ok: true,
          found: true,
          summary: evidence.excerpt,
          outlineMd: '',
          sourceNote: evidence.url,
          usage: emptyUsage(),
        };
      // 短简介能确认书目，但不足以支撑剧情推断，直接展示并节省一次模型调用。
      if (evidence.excerpt.length < 80 && evidence.url.startsWith('https://www.zongheng.com/'))
        return {
          ok: true,
          found: true,
          summary: evidence.excerpt,
          outlineMd: '',
          sourceNote: '已核对书名与作者。公开简介较短，可用原稿补充人物和剧情。来源 ' + evidence.url,
          usage: emptyUsage(),
        };
      taskStatus('已匹配书名与作者，等待模型整理');
      const built = buildBookResearchContext({ title: input.title, author: input.author, evidence });
      const ctrl = new AbortController();
      const outcome = await runSingleWorkerJson(
        deps.launchWorker,
        config,
        'research',
        built.payload,
        ctrl.signal,
        90_000,
        {
          promptVersion: built.promptVersion,
          contextMeta: built.meta,
        }
      );
      if (!outcome.ok) {
        const { code } = outcome;
        return { ok: false, code, message: errorMessage(outcome.code) };
      }

      try {
        const rawJson = extractJsonObject(outcome.text);
        const validated = bookResearchOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          return { ok: false, code: 'INVALID_OUTPUT', message: errorMessage('INVALID_OUTPUT') };
        }
        const usage: AgentUsage = {
          knownTokens: outcome.receipt.total ?? 0,
          missing: outcome.receipt.total === null ? 1 : 0,
          calls: 1,
          tools: 0,
        };
        return {
          ok: true,
          found: true,
          summary: validated.data.found ? validated.data.summary.trim() : evidence.excerpt,
          outlineMd: validated.data.found ? validated.data.outlineMd.trim() : '',
          sourceNote: validated.data.found
            ? '公开资料来源 ' + evidence.url
            : '已核对书名与作者，仅展示公开资料，剧情请以原稿为准。来源 ' + evidence.url,
          usage,
        };
      } catch {
        return { ok: false, code: 'INVALID_OUTPUT', message: errorMessage('INVALID_OUTPUT') };
      }
    },

    storyHistory(rawWorkId: string): WorkStoryMessage[] {
      const workId = idSchema.parse(rawWorkId);
      return db
        .prepare(
          `SELECT id, speaker, body, created_at
           FROM conversation
           WHERE work_id = ? AND episode_id IS NULL AND scope = 'story'
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(workId)
        .map((row) => ({
          id: String(row.id),
          speaker: String(row.speaker) as 'author' | 'assistant',
          body: String(row.body),
          createdAtMs: Number(row.created_at),
        }));
    },

    storyStop(rawInput: StoryStopInput): boolean {
      const parsed = storyStopSchema.safeParse(rawInput);
      if (!parsed.success) return false;
      const running = activeStory.get(parsed.data.workId);
      if (!running) return false;
      if (parsed.data.operationId && running.operationId !== parsed.data.operationId) return false;
      running.controller.abort();
      return true;
    },

    async storyDiscuss(rawInput: StoryDiscussInput): Promise<StoryDiscussResult> {
      const parsed = storyDiscussSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: parsed.error.issues[0]?.message || '讨论参数无效。',
          usage: emptyUsage(),
        };
      }
      const input = parsed.data;
      if (activeStory.has(input.workId)) {
        return {
          state: 'failed',
          code: 'NETWORK',
          message: 'AI 编剧正在整理本轮大纲建议，请稍候或先停止当前对话。',
          usage: emptyUsage(),
        };
      }
      if (!deps.settings || !deps.launchWorker) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '尚未初始化模型服务，请前往设置配置聊天模型。',
          usage: emptyUsage(),
        };
      }

      const workRow = db
        .prepare('SELECT id, title, author, synopsis, outline_md, book_rev FROM works WHERE id = ?')
        .get(input.workId);
      if (!workRow) {
        return { state: 'stale', code: 'STALE', message: '作品已不存在。', usage: emptyUsage() };
      }
      if (Number(workRow.book_rev) !== input.baseBookRev) {
        return {
          state: 'stale',
          code: 'STALE',
          message: '故事档案已更新，请刷新后继续讨论。',
          usage: emptyUsage(),
        };
      }

      let config: ChatConnection;
      try {
        config = await deps.settings.chatConnection(input.providerId);
      } catch (error) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: error instanceof SettingsError ? error.message : '尚未配置聊天模型，请先在设置中配置。',
          usage: emptyUsage(),
        };
      }
      if (!config.configured) {
        return {
          state: 'failed',
          code: 'CONFIG',
          message: '尚未配置聊天模型密钥，请前往设置配置。',
          usage: emptyUsage(),
        };
      }

      const built = buildStoryOutlineContext(db, {
        workId: input.workId,
        workTitle: String(workRow.title),
        author: String(workRow.author ?? ''),
        synopsis: String(workRow.synopsis ?? ''),
        currentOutlineMd: String(workRow.outline_md ?? ''),
        currentDraftMd: input.currentDraftMd ?? null,
        bookRev: Number(workRow.book_rev),
        request: input.request,
      });

      const controller = new AbortController();
      activeStory.set(input.workId, { workId: input.workId, operationId: input.operationId, controller });

      try {
        const outcome = await runSingleWorkerJson(
          deps.launchWorker,
          config,
          'story',
          built.payload,
          controller.signal,
          120_000,
          { promptVersion: built.promptVersion, contextMeta: built.meta }
        );
        if (!outcome.ok) {
          if (outcome.code === 'STOP') {
            return { state: 'cancelled', code: 'STOP', message: errorMessage('STOP'), usage: emptyUsage() };
          }
          const { code } = outcome;
          return { state: 'failed', code, message: errorMessage(outcome.code), usage: emptyUsage() };
        }

        const rawJson = extractJsonObject(outcome.text);
        const validated = storyOutlineOutputSchema.safeParse(rawJson);
        if (!validated.success) {
          return {
            state: 'failed',
            code: 'INVALID_OUTPUT',
            message: errorMessage('INVALID_OUTPUT'),
            usage: emptyUsage(),
          };
        }

        const latestRow = db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId);
        if (!latestRow || Number(latestRow.book_rev) !== input.baseBookRev) {
          return {
            state: 'stale',
            code: 'STALE',
            message: '故事档案在讨论过程中已发生更新，请基于最新版继续讨论。',
            usage: emptyUsage(),
          };
        }

        const now = Date.now();
        const authorMessage: WorkStoryMessage = {
          id: randomUUID(),
          speaker: 'author',
          body: input.request,
          createdAtMs: now,
        };
        const assistantMessage: WorkStoryMessage = {
          id: randomUUID(),
          speaker: 'assistant',
          body: validated.data.reply.trim(),
          createdAtMs: now + 1,
        };

        transaction(db, () => {
          const insMsg = db.prepare(
            `INSERT INTO conversation(work_id, id, episode_id, scope, speaker, body, created_at)
             VALUES (?, ?, NULL, 'story', ?, ?, ?)`
          );
          insMsg.run(input.workId, authorMessage.id, 'author', authorMessage.body, authorMessage.createdAtMs);
          insMsg.run(
            input.workId,
            assistantMessage.id,
            'assistant',
            assistantMessage.body,
            assistantMessage.createdAtMs
          );
        });

        const draftMd = validated.data.draftOutlineMd?.trim() || null;
        return {
          state: 'succeeded',
          authorMessage,
          assistantMessage,
          draftOutlineMd: draftMd,
          usage: {
            knownTokens: outcome.receipt.total ?? 0,
            missing: outcome.receipt.total === null ? 1 : 0,
            calls: 1,
            tools: 0,
          },
        };
      } catch {
        return {
          state: 'failed',
          code: 'INVALID_OUTPUT',
          message: errorMessage('INVALID_OUTPUT'),
          usage: emptyUsage(),
        };
      } finally {
        activeStory.delete(input.workId);
      }
    },

    async storyAccept(rawInput: StoryAcceptInput): Promise<WorkDetail> {
      const parsed = storyAcceptSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new WorkError(parsed.error.issues[0]?.message || '采纳故事档案参数无效。');
      }
      const input = parsed.data;
      const cleanOutline = input.outlineMd.trim();

      transaction(db, () => {
        const row = db.prepare('SELECT book_rev FROM works WHERE id = ?').get(input.workId);
        if (!row) throw new WorkError('作品已不存在。');
        if (Number(row.book_rev) !== input.baseBookRev) {
          throw new WorkError('故事档案已被更新，请刷新后重新核对再采纳。');
        }
        const now = Date.now();
        const nextRev = input.baseBookRev + 1;
        db.prepare('UPDATE works SET outline_md = ?, book_rev = ?, updated_at = ? WHERE id = ?').run(
          cleanOutline,
          nextRev,
          now,
          input.workId
        );
        db.prepare(
          `INSERT INTO story_notes(work_id, id, kind, body, book_rev, updated_at)
           VALUES (?, ?, 'outline', ?, ?, ?)`
        ).run(input.workId, randomUUID(), cleanOutline, nextRev, now);
      });

      await syncWorkBookMdCopy(rootOf(db), input.workId, cleanOutline);
      const detail = await getWorkDetail(db, input.workId);
      if (!detail) throw new WorkError('作品已不存在。');
      return detail;
    },
  };
};
