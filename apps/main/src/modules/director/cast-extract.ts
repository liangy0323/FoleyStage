import { cleanManuscript } from '@foleystage/shared';
import type { AgentUsage, ExtractCastCandidate, ExtractCastInput, ExtractCastResult } from '@foleystage/shared';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { buildCastExtractContext, readBookContext } from '@/agent/context';
import { taskStatus } from '@/infrastructure/jobs';
import type { SettingsService } from '@/modules/settings';
import { SettingsError } from '@/modules/settings';
import { RESERVED_NARRATOR_NAME } from '@/modules/works/shared';
import type { ChatConnection, WorkerLike } from '@/types';
import { castOutputSchema, extractJsonPayload } from './prepare-helpers';
import { emptyUsage, reasonMessage, reviewNoise, runWorkerJsonCall } from './worker-call';

const idSchema = z.string().trim().min(1).max(160);
const modeSchema = z.enum(['adapt', 'faithful', 'script']);

const extractCastSchema = z
  .strictObject({
    operationId: idSchema,
    workId: idSchema.optional(),
    workTitle: z.string().trim().max(120).default('未命名作品'),
    mode: modeSchema,
    excerpt: z.string().optional(),
    excerpts: z.array(z.string()).max(10).optional(),
    outlineMd: z.string().trim().max(10_000).optional(),
    providerId: idSchema.optional(),
    model: idSchema.optional(),
    effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullish(),
  })
  .transform((data) => {
    const rawList = data.excerpts && data.excerpts.length > 0 ? data.excerpts : data.excerpt ? [data.excerpt] : [];
    const sampledExcerpts = rawList
      .map((item) => item.slice(0, 4000))
      .filter((item) => item.trim().length > 0)
      .slice(0, 3);
    return { ...data, sampledExcerpts };
  })
  .refine((data) => data.sampledExcerpts.length > 0, '请先提供原稿正文。');

export const extractCastCandidates = async (
  db: DatabaseSync,
  settings: Pick<SettingsService, 'chatConnection'>,
  deps: {
    launchWorker: () => WorkerLike;
    activeCast: Map<string, AbortController>;
  },
  rawInput: ExtractCastInput
): Promise<ExtractCastResult> => {
  const parsed = extractCastSchema.safeParse(rawInput);
  if (!parsed.success) {
    return { ok: false, code: 'INVALID_OUTPUT', message: parsed.error.issues[0]?.message || '原稿内容无效。' };
  }
  const input = parsed.data;

  let config: ChatConnection;
  try {
    config = await settings.chatConnection(input.providerId);
  } catch (error) {
    const msg =
      error instanceof SettingsError
        ? error.message
        : '尚未配置聊天模型，请先在设置中配置模型，或直接手动添加角色 / 跳过本步。';
    return { ok: false, code: 'CONFIG', message: msg };
  }
  if (!config.configured) {
    return {
      ok: false,
      code: 'CONFIG',
      message: '尚未配置聊天模型密钥，请前往设置配置，或直接手动添加角色 / 跳过本步。',
    };
  }

  const existingCharacters = input.workId
    ? db
        .prepare('SELECT id, name, role_type, story_profile FROM characters WHERE work_id = ?')
        .all(input.workId)
        .map((row) => ({
          id: String(row.id),
          name: String(row.name),
          roleType: String(row.role_type),
          storyProfile: String(row.story_profile ?? ''),
        }))
    : [];
  const existingNames = new Set(existingCharacters.map((c) => c.name));

  const controller = new AbortController();
  deps.activeCast.set(input.operationId, controller);

  try {
    const reviewUsage = emptyUsage();
    const removed = await reviewNoise(
      input.sampledExcerpts,
      deps.launchWorker,
      config,
      controller.signal,
      () => taskStatus('正在复核疑似水印和广告'),
      (receipt) => {
        reviewUsage.calls++;
        if (receipt?.total == null) reviewUsage.missing++;
        else reviewUsage.knownTokens += receipt.total;
      }
    );
    const excerpts = input.sampledExcerpts.map((text) => cleanManuscript(text, new Set(removed)).text.trim());
    const book = input.workId ? readBookContext(db, input.workId) : null;
    const storedOutline = input.outlineMd?.trim() || book?.outlineMd.trim() || '';
    const built = buildCastExtractContext({
      workId: input.workId,
      bookRev: book?.bookRev,
      workTitle: input.workTitle,
      mode: input.mode,
      existingCharacters,
      storyOutline: storedOutline,
      excerpts,
    });
    taskStatus('正在从原稿开头提取角色候选与旁白建议…');
    const outcome = await runWorkerJsonCall(
      deps.launchWorker,
      config,
      'cast',
      built.payload,
      controller.signal,
      90_000,
      (phase) => taskStatus(phase === 'thinking' ? '正在分析人物与对白' : '正在整理角色与旁白声线建议'),
      { promptVersion: built.promptVersion, contextMeta: built.meta }
    );
    if (!outcome.ok) {
      const code = outcome.code === 'BUDGET' || outcome.code === 'PROCESS_EXIT' ? 'NETWORK' : outcome.code;
      return { ok: false, code, message: reasonMessage(outcome.code) };
    }

    const rawJson = extractJsonPayload(outcome.text);
    const validated = castOutputSchema.safeParse(rawJson);
    if (!validated.success) {
      return { ok: false, code: 'INVALID_OUTPUT', message: '角色识别结果格式异常，请重试或手动添加角色。' };
    }

    const seen = new Set<string>();
    const advice = (voice?: { prompt?: string; preview?: string }, profile?: string) => {
      const prompt = voice?.prompt?.trim() ?? '';
      const preview = voice?.preview?.trim() ?? '';
      if (!prompt && !preview) return undefined;
      return { prompt: prompt === profile?.trim() ? '' : prompt, preview, usedOutline: Boolean(storedOutline) };
    };
    const candidates: ExtractCastCandidate[] = [];
    for (const item of validated.data.candidates) {
      const name = item.name.trim();
      if (!name || name === RESERVED_NARRATOR_NAME || existingNames.has(name) || seen.has(name)) continue;
      seen.add(name);
      candidates.push({
        name,
        roleType: item.roleType,
        storyProfile: item.storyProfile.trim(),
        aliases: item.aliases.filter((a) => a !== RESERVED_NARRATOR_NAME && a !== name),
        gender: item.gender ?? null,
        ageBand: item.ageBand ?? null,
        evidence: item.evidence.trim(),
        ...(item.prompt || item.preview ? { voiceAdvice: advice(item, item.storyProfile) } : {}),
      });
    }

    const usage: AgentUsage = {
      knownTokens: reviewUsage.knownTokens + (outcome.receipt.total ?? 0),
      missing: reviewUsage.missing + (outcome.receipt.total === null ? 1 : 0),
      calls: reviewUsage.calls + 1,
      tools: 0,
    };

    return {
      ok: true,
      openingOutline: validated.data.openingOutline || null,
      narratorStyle: validated.data.narratorStyle.trim(),
      ...(validated.data.narratorVoice
        ? {
            narrator: {
              voiceAdvice: advice(validated.data.narratorVoice),
              gender: validated.data.narratorVoice.gender,
              ageBand: validated.data.narratorVoice.ageBand,
            },
          }
        : {}),
      candidates,
      usage,
    };
  } catch {
    return { ok: false, code: 'INVALID_OUTPUT', message: '角色识别解析失败，请重试或手动添加角色。' };
  } finally {
    deps.activeCast.delete(input.operationId);
  }
};
