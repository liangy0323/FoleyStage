import { z } from 'zod';
import type { CastOutput, CharacterExtractPromptInput, PromptSpec } from '@/types';
import { extractJsonObject } from './extract-json-object';

export const CHARACTER_EXTRACT_PROMPT_VERSION = 'character-extract@1.0.0';

const genderField = z.enum(['male', 'female', 'neutral']).nullable().optional();
const ageField = z.enum(['youth', 'young', 'middle', 'elder']).nullable().optional();

export const castOutputSchema: z.ZodType<CastOutput> = z.object({
  openingOutline: z.string().trim().max(4000).nullish(),
  narratorVoice: z
    .object({
      prompt: z.string().trim().max(500).catch(''),
      preview: z.string().trim().max(200).catch(''),
      gender: genderField.default(null).catch(null),
      ageBand: ageField.default(null).catch(null),
    })
    .nullish()
    .transform((v) => v ?? undefined),
  narratorStyle: z.string().max(500).optional().default(''),
  candidates: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(64),
        roleType: z.enum(['lead', 'supporting', 'unspecified']).optional().default('unspecified'),
        storyProfile: z.string().max(500).optional().default(''),
        aliases: z.array(z.string().trim().min(1).max(64)).max(12).optional().default([]),
        gender: genderField.default(null),
        ageBand: ageField.default(null),
        prompt: z.string().trim().max(500).catch(''),
        preview: z.string().trim().max(200).catch(''),
        evidence: z.string().max(400).optional().default(''),
      })
    )
    .max(30)
    .default([]),
});

const SYSTEM_PROMPT = [
  '你是有声剧选角导演。根据给定原稿片段、作品名、制作方式与已有角色，提取本段实际发声或直接登场的角色候选，并提出本剧旁白风格建议。',
  '严格遵守：',
  '1. 旁白始终独立，严禁把「旁白」放入 candidates，也不要把书名、作者、地名、网址、动作指示或音效当成角色。',
  '2. 区分发言人、被称呼的人与被提及的人，结合引号前后动作与语境判断真正说话的人。仅被提及的远期人物不加入候选。',
  '3. 已有角色列表中已存在的人物不要重复列入 candidates。',
  '4. 参考作品档案 storyOutline 和当前原稿，为旁白及每个候选分别设计辨识度不同的稳定声线。prompt 只描述听感、发声位置、气息、音质、咬字、语速及习惯性收尾。不要写姓名、职业、剧情、性格小传或单场演法。gender 和 ageBand 是与声线一致的听感建议，未知填 JSON null，遵循作者已有设定。不要依据题材机械选择性别年龄。',
  '5. preview 选取该人物明确说出的连续原话，旁白取叙述原句，15 至 200 字，不带外层引号、说话人或动作标注。没有合适长句可以结合开篇为该声音拟一段不虚构剧情的试镜短句。evidence 仍须为真实原文。',
  '6. 只输出严格合法的 JSON 对象，不要输出任何额外说明或代码块标记之外的文字：',
  '{"openingOutline":"依据简介、目录和所给开篇整理故事起点、人物关系与已出现的矛盾，不推断后续剧情，缺乏依据时留空","narratorVoice":{"prompt":"旁白声线","preview":"旁白试镜","gender":null,"ageBand":null},"narratorStyle":"一句可听辨的旁白演播风格（缺依据可留空串）","candidates":[{"name":"角色姓名","roleType":"lead|supporting|unspecified","prompt":"角色声线","preview":"角色试镜","storyProfile":"性格与说话习惯摘要（缺依据可留空串）","aliases":["可选别称"],"gender":"male|female|neutral|null","ageBand":"youth|young|middle|elder|null","evidence":"来自原稿的简短原文依据"}]}',
].join('\n');

export const characterExtractPromptSpec: PromptSpec<CharacterExtractPromptInput, CastOutput> = {
  id: 'character-extract',
  kind: 'cast',
  version: CHARACTER_EXTRACT_PROMPT_VERSION,
  buildSystemPrompt: () => SYSTEM_PROMPT,
  formatUserInput: (input) =>
    JSON.stringify({
      workTitle: input.workTitle,
      mode: input.mode,
      existingCharacters: input.existingCharacters,
      ...(input.storyOutline ? { storyOutline: input.storyOutline } : {}),
      ...(input.excerpts && input.excerpts.length > 1
        ? { excerpts: input.excerpts }
        : { excerpt: input.excerpt ?? input.excerpts?.[0] ?? '' }),
    }),
  outputSchema: castOutputSchema,
  validateOutput: (rawText) => {
    try {
      const parsed = castOutputSchema.safeParse(extractJsonObject(rawText));
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || '角色提取输出结构无效。' };
      return { ok: true, data: parsed.data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '角色提取 JSON 解析失败。' };
    }
  },
  regressionSample: {
    description: '提取发言人物与独立旁白建议，不默认预填女青年，不将旁白写入 candidates',
    input: {
      workTitle: '半间古屋',
      mode: 'adapt',
      existingCharacters: [{ id: 'narrator', name: '旁白', roleType: 'narrator', storyProfile: '' }],
      excerpt: '夜雨砸在挡风玻璃上，宋怀昭按灭屏幕冷声道：“这导航又指错路了。”',
    },
    expectedShape: { narratorVoice: 'object', candidates: ['宋怀昭'] },
  },
};
