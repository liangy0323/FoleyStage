import { z } from 'zod';
import type {
  EpisodePlanFormat,
  EpisodePlanPromptInput,
  EpisodePlanPromptOptions,
  PrepareChunkOutput,
  PromptSpec,
} from '@/types';
import { PERFORMANCE_DIRECTION_RULES } from './performance-guide';
import { SOUND_DESIGN_RULES, soundCueOutputSchema } from './sound-design';
import { extractJsonObject } from './extract-json-object';

export const EPISODE_PLAN_PROMPT_VERSION = 'episode-plan@2.1.0';

export const episodePlanPromptVersion = (format: EpisodePlanFormat = 'full'): string =>
  format === 'compact' ? 'episode-plan@2.2.0:compact' : `${EPISODE_PLAN_PROMPT_VERSION}:${format}`;

export const prepareChunkOutputSchema: z.ZodType<PrepareChunkOutput> = z.object({
  openingOutline: z.string().max(12000).nullable().optional().default(null),
  directorIntro: z.string().max(2000).optional().default(''),
  scenes: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64),
        listener: z.string().max(300).nullable().optional().default(null),
        context: z.string().max(1000).nullable().optional().default(null),
        turningPoint: z.string().max(500).nullable().optional().default(null),
        direction: z.string().trim().min(1).max(1000),
        notes: z.array(z.string().trim().min(1).max(400)).max(12).optional().default([]),
      })
    )
    .min(1)
    .max(40),
  lines: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64),
        sceneId: z.string().trim().min(1).max(64),
        speakerType: z.enum(['narrator', 'character']),
        characterId: z.string().trim().max(160).nullable().optional().default(null),
        speakerName: z.string().trim().max(64).nullable().optional().default(null),
        publicName: z.string().trim().max(64).nullable().optional().default(null),
        ambiguous: z.boolean().optional().default(false),
        unresolvedName: z.string().trim().max(64).nullable().optional().default(null),
        attributionEvidence: z.string().trim().max(400).nullable().optional().default(null),
        body: z.string().trim().min(1).max(4000),
        sourceRelation: z.enum(['quote', 'adapt', 'inferred', 'added']).optional().default('quote'),
        sourceQuote: z.string().max(4000).nullable().optional().default(null),
        expression: z.string().trim().max(120).nullable().optional().default(null),
        intent: z.string().trim().max(500).nullable().optional().default(null),
        direction: z.string().trim().max(1000).nullable().optional().default(null),
        listeners: z.array(z.string().trim().min(1).max(64)).max(10).optional().default([]),
        trigger: z
          .object({
            kind: z.enum(['line', 'cue', 'event']),
            targetLineId: z.string().trim().max(64).nullable().optional().default(null),
            targetCueId: z.string().trim().max(64).nullable().optional().default(null),
            context: z.string().trim().max(300).nullable().optional().default(null),
          })
          .nullable()
          .optional()
          .default(null),
        gapAfterMs: z.number().int().min(0).max(10000).nullable().optional().default(null),
      })
    )
    .min(1)
    .max(400),
  segments: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64),
        lineIds: z.array(z.string().trim().min(1).max(64)).min(1),
        reason: z.string().trim().min(1).max(500),
        carryIn: z.string().trim().max(500).nullable().optional().default(null),
        sceneSound: z.string().trim().max(500).nullable().optional().default(null),
      })
    )
    .max(200)
    .optional()
    .default([]),
  soundCues: z.array(soundCueOutputSchema).max(200).optional().default([]),
});

const SHARED_CORE_SECTIONS = [
  '你是有声剧总编剧与 AI 导演，负责将本集原稿片段排成一场能直接听懂、有表演关系的导演稿。',
  '核心原则：',
  '1. 尊重制作方式：',
  '   - script（按剧本制作）：保留角色署名、原始台词与顺序，将演播指导、舞台提示与朗读正文分开；不改写或遗漏台词。',
  '   - faithful（忠实演播）：保留原文措辞与顺序，准确拆分叙述（旁白）与对白，不润色、不增删。',
  '   - adapt（有声剧改编）：将小说叙述与对白整理为适合听觉表演的台词与旁白，完整覆盖本段全部剧情与关键信息，严禁漏掉整场或后半段。',
  '2. 归属核对：叙述与对白严格分开。结合后置署名、引号前后动作、人物关系、对话轮次、已有角色及别称确定真正发声的说话人。区分发言者与被称呼、被提及的人。遇到无引号对白与叙述混排、倒装署名或同名人物时，结合上下文动作核对，确实无法判断时才设 ambiguous=true、speakerName=null，并填 unresolvedName 与 attributionEvidence；严禁把未知台词默认归给主角或全部塞给旁白。',
  `3. 演法与接话：${PERFORMANCE_DIRECTION_RULES}`,
  '4. 按表演关系连录：兼顾每段最多三种不同参考音色和120秒的限制，超出时优先在自然停顿切开。优先把连续问答、追问、打断、试探与回避、同一口气的长旁白组织在同一连录段（segments）；若某句必须等独立音效结束再开口，则该句作为新段首句并在音效中标明 waitBeforeLineId。',
  `5. 声音安排：${SOUND_DESIGN_RULES}`,
  '6. 故事档案：仅当输入 needOpeningOutline=true 时，基于本段原稿已有事实写一段简明 openingOutline（Markdown），绝不编造后文或结局；否则 openingOutline 必须为 null。',
  '7. 仅首块写全剧构思，后续只写场景变化。素材简表为 [id,kind,name]。只输出严格合法的 JSON 对象，省略所有为 null、默认值及空数组的可选字段，不复述原文作为指导，演法简明具体，结构如下：',
];

const FULL_SCHEMA_EXAMPLE =
  '{"openingOutline":null,"directorIntro":"本集导演整体构思","scenes":[{"id":"s1","listener":"听众位置","context":"本场前情","turningPoint":"表演转折","direction":"整场调度","notes":["可选场次演法要点"]}],"lines":[{"id":"L01","sceneId":"s1","speakerType":"narrator|character","characterId":null,"speakerName":"林夏","publicName":"林夏","ambiguous":false,"unresolvedName":null,"attributionEvidence":null,"body":"实际朗读正文（不含角色名与动作说明）","sourceRelation":"quote|adapt|inferred|added","sourceQuote":"原稿对应原文片段","expression":"情绪概括","intent":"动作与目的","direction":"具体可执行的演播指导","listeners":["周远"],"trigger":{"kind":"line|cue|event","targetLineId":null,"targetCueId":null,"context":null},"gapAfterMs":null}],"segments":[{"id":"seg1","lineIds":["L01","L02"],"reason":"连录理由","carryIn":null,"sceneSound":null}],"soundCues":[{"id":"cue1","kind":"sfx|ambience|bgm","label":"声音名称与动作描述","libraryItemId":null,"startLineId":"L01","endLineId":null,"anchorKind":"start|middle|end","anchorRatio":null,"offsetMs":0,"waitBeforeLineId":null,"playMode":"once|loop","gainDb":0,"fadeInMs":0,"fadeOutMs":0}]}';

const INDEXED_SCRIPT_SUFFIX = [
  '原稿已按署名逐行编号。逐行按序输出，id 原样引用一次。不要抄写台词、署名、出处，由本地按 id 还原。每句只需 id、sceneId、direction（简明，顺接的旁白可更短），仅有需要时补 listeners、gapAfterMs、trigger。先输出 lines。',
  '{"lines":[{"id":"L1","sceneId":"s1","direction":"接住反问，略停，压低声音收住句尾"}],"scenes":[{"id":"s1","direction":"调度","listener":"听众位置","context":"前情","turningPoint":"转折"}],"segments":[{"id":"p1","lineIds":["L1"],"reason":"连录理由","carryIn":"可选接话","sceneSound":"可选随段声音"}],"soundCues":[{"id":"c1","kind":"sfx|ambience|bgm","label":"声音动作","startLineId":"L1","endLineId":"L1","anchorKind":"start|middle|end","playMode":"once|loop","gainDb":-6}],"directorIntro":"仅首块填写","openingOutline":null}',
  '独立音效按需补 libraryItemId、waitBeforeLineId、offsetMs、fadeInMs、fadeOutMs；trigger 需要 kind(line|cue|event) 及对应 targetLineId 或 targetCueId。没有音效时 soundCues 为空数组。',
].join('\n');

const COMPACT_SUFFIX = [
  'manuscriptChunk 中【S数字】是当前块原句编号，不是台词。逐句覆盖，保留说话人、听者、接话触发、转折、停顿、连录关系和声音安排。台词 id 独立唯一。',
  '整句照读只写 ref，默认 sourceRelation 为 quote。拆句照读须给可唯一定位的原文 body。跨句或跨段合并用 ref 与 through 表示首末编号（含），必须写实际 body。忠实演播只允许按原序引用。',
  '改编用 adapt 并标 ref，推断用 inferred，新增用 added，三者必写实际朗读 body。不得输出 sourceQuote、编号标记或空占位。仅按需写 openingOutline、characterId、publicName、ambiguous、unresolvedName、attributionEvidence。',
  '{"directorIntro":"本集构思","scenes":[{"id":"s1","listener":"屋内近处","context":"门外突然安静","turningPoint":"听到回应","direction":"先留白再逼问"}],"lines":[{"id":"L1","sceneId":"s1","speakerType":"narrator","ref":"S0","direction":"把尾音留给屋里的人"},{"id":"L2","sceneId":"s1","speakerType":"character","speakerName":"林夏","ref":"S12","sourceRelation":"adapt","body":"你听见了吗？","expression":"迟疑","intent":"求证","listeners":["周远"],"trigger":{"kind":"line","targetLineId":"L1"},"direction":"等声音消失再轻问","gapAfterMs":300}],"segments":[{"id":"g1","lineIds":["L1","L2"],"reason":"紧接旁白","carryIn":"延续试探","sceneSound":"轻微风声"}],"soundCues":[{"id":"c1","kind":"sfx","label":"敲门声","startLineId":"L1","anchorKind":"end","gainDb":-8}]}',
  'trigger 可用 line、cue、event，对应 targetLineId、targetCueId、context。声音可用 sfx、ambience、bgm，按需补 libraryItemId、endLineId、anchorRatio、offsetMs、waitBeforeLineId、playMode、fadeInMs、fadeOutMs。',
].join('\n');

export const buildEpisodePlanSystemPrompt = (options?: EpisodePlanPromptOptions): string => {
  const format: EpisodePlanFormat = options?.planFormat ?? 'full';
  if (format === 'compact') return [...SHARED_CORE_SECTIONS, COMPACT_SUFFIX].join('\n');
  return [...SHARED_CORE_SECTIONS, format === 'indexed_script' ? INDEXED_SCRIPT_SUFFIX : FULL_SCHEMA_EXAMPLE].join(
    '\n'
  );
};

export const episodePlanPromptSpec: PromptSpec<EpisodePlanPromptInput, PrepareChunkOutput, EpisodePlanPromptOptions> = {
  id: 'episode-plan',
  kind: 'prepare',
  version: EPISODE_PLAN_PROMPT_VERSION,
  buildSystemPrompt: buildEpisodePlanSystemPrompt,
  formatUserInput: (input) => JSON.stringify(input),
  outputSchema: prepareChunkOutputSchema,
  validateOutput: (rawText) => {
    try {
      const parsed = prepareChunkOutputSchema.safeParse(extractJsonObject(rawText));
      if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message || '剧本规划输出结构无效。' };
      return { ok: true, data: parsed.data };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : '剧本规划 JSON 解析失败。' };
    }
  },
  regressionSample: {
    description: '显式区分 full、compact 与 indexed_script 规划协议，字段顺序变动不影响系统提示词选择',
    input: {
      indexedLines: true,
      workTitle: '停摆的钟',
      workSynopsis: '午夜旧宅悬案。',
      storyOutline: null,
      needOpeningOutline: false,
      episodeNumber: 1,
      episodeTitle: '雨夜来客',
      mode: 'script',
      chunkIndex: 0,
      totalChunks: 1,
      cast: [{ id: 'narrator', name: '旁白', roleType: 'narrator', storyProfile: '', aliases: [] }],
      localSoundLibrary: [],
      previousTail: [],
      manuscriptChunk: 'L1 旁白：门外响了两下。',
    },
    expectedShape: { scenes: 'non-empty', lines: 'non-empty', segments: 'array', soundCues: 'array' },
  },
};
