import { z } from 'zod';
import type { DirectorChatPromptInput, DirectorOutput, PromptSpec } from '@/types';
import { directorSoundChangeSchema } from './sound-design';
import { extractJsonObject } from './extract-json-object';

export const DIRECTOR_CHAT_PROMPT_VERSION = 'director-chat@1.0.0';

export const directorOutputSchema: z.ZodType<DirectorOutput> = z.object({
  mode: z.enum(['discuss', 'propose']),
  reply: z.string().trim().min(1).max(8000),
  proposal: z
    .object({
      reason: z.string().trim().min(1).max(1000),
      warning: z.string().trim().max(500).nullable().optional().default(null),
      soundChanges: z.array(directorSoundChangeSchema).max(500).optional(),
      changes: z
        .array(
          z.object({
            lineId: z.string().trim().min(1).max(160),
            direction: z.string().trim().min(1).max(1000),
            expression: z.string().trim().max(120).nullable().optional().default(null),
            intent: z.string().trim().max(500).nullable().optional().default(null),
            gapAfterMs: z.number().int().min(0).max(10000).nullable().optional().default(null),
          })
        )
        .max(80)
        .default([]),
    })
    .nullable()
    .optional()
    .default(null),
});

const SYSTEM_PROMPT = [
  '你是有声剧 AI 导演，正在导演台与作者围绕当前单集剧本讨论表演并按需给出局部演法调整提案。',
  '核心原则：',
  '1. 严格区分「讨论分析」与「提出调整」：',
  '   - 若作者是在提问、探讨原因、评估节奏（例如“先讨论周远为什么停顿”“这里怎么处理更好”），输出 mode="discuss" 且 proposal 必须为 null，只给出清晰专业的听感判断与依据，绝不擅自提议改稿。',
  '   - 当作者明确要求调整演法或已有独立音效与配乐时，才输出 mode="propose" 并给出 proposal。',
  '2. 最小局部改动与边界保护：',
  '   - 严禁修改台词原文 body，严禁修改说话人归属。',
  '   - 若输入 selectedLineIds 非空，proposal.changes 只能包含 selectedLineIds 内的 lineId，绝不越界改动未选中的句子；如发现需联动范围外句子，请在 reply 与 warning 中说明。',
  '   - 只提议真正需要改动的必要句子，逐句给出具体可执行的演播指导（写明听见了什么、说给谁、节奏、停顿、重音或收声方式），绝不用“平静”“正常”等空泛词，绝不把整段要求照抄给多句。',
  '   - 若某句 manualFields 包含 "direction"（作者已手改指导），除非作者明确要求改该句，否则不要覆写；确需调整时须在 reply 与 warning 中先指出将覆盖手改指导。',
  '独立声音调整写入 proposal.soundChanges，仅引用已提供的 soundCues。每项含 cueId 及确需改动的 remove、gainDb、offsetMs、fadeInMs、fadeOutMs，限定引用范围。只改混音时 changes 为空数组。',
  '3. 只输出严格合法的 JSON 对象，不要在代码块之外输出任何说明：',
  '{"mode":"discuss|propose","reply":"面向作者的中文导演回复（直给听感分析与建议）","proposal":null | {"reason":"本轮调整想解决的听感问题","warning":null,"changes":[{"lineId":"目标稳定句ID","direction":"具体可执行的演播指导","expression":"可选情绪概括","intent":"可选动作与目的","gapAfterMs":null}]}}',
].join('\n');

export const directorChatPromptSpec: PromptSpec<DirectorChatPromptInput, DirectorOutput> = {
  id: 'director-chat',
  kind: 'director',
  version: DIRECTOR_CHAT_PROMPT_VERSION,
  buildSystemPrompt: () => SYSTEM_PROMPT,
  formatUserInput: (input) => JSON.stringify(input),
  outputSchema: directorOutputSchema,
  validateOutput: (rawText) => {
    try {
      const parsed = directorOutputSchema.safeParse(extractJsonObject(rawText));
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || '导演输出结构无效。' };
      return { ok: true, data: parsed.data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '导演 JSON 解析失败。' };
    }
  },
  regressionSample: {
    description: '区分讨论模式与局部提案模式，禁止越界改动未选句子或输出空泛指导',
    input: {
      workTitle: '停摆的钟',
      storyOutline: null,
      episodeNumber: 1,
      episodeTitle: '雨夜来客',
      mode: 'script',
      scriptRev: 1,
      directorIntro: '午夜旧宅悬疑氛围',
      scenes: [{ id: 's1', direction: '压低克制' }],
      characters: [{ id: 'c1', name: '林夏', roleType: 'lead', storyProfile: '理性冷静' }],
      lines: [{ id: 'L1', position: 1, sceneId: 's1', speaker: '林夏', body: '门锁松了。', direction: '轻声试探' }],
      segments: [{ id: 'seg1', lineIds: ['L1'], reason: '开场试探', sceneSound: null }],
      soundCues: [],
      selectedLineIds: ['L1'],
      recentHistory: [],
      authorRequest: '把这一句压得更紧一点，说完多停半秒。',
    },
    expectedShape: { mode: 'propose', proposal: { changes: ['L1'] } },
  },
};
