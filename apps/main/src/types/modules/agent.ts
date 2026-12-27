import type { z } from 'zod';
import type { commandSchema, eventSchema, receiptSchema } from '@/agent/runtime/protocol';
import type { readSchema } from '@/agent/tools';

/**
 * 每个执行进程只承担一个任务轮次，宿主通过进程身份关联操作编号。
 */
export type AgentTask = Extract<z.infer<typeof commandSchema>, { type: 'start' }>;
/**
 * 执行进程发出的受控事件。
 */
export type AgentEvent = z.infer<typeof eventSchema>;
/**
 * 服务商实际回执的用量与追踪编号。
 */
export type Receipt = z.infer<typeof receiptSchema>;
/**
 * 只读工具允许访问的档案分区和页码。
 */
export type ReadInput = z.infer<typeof readSchema>;

/**
 * 所有已真实落地的 AI 任务种类（不为未开发功能虚构执行入口）。
 */
export type PromptTaskKind =
  | 'discussion'
  | 'voice_prompt'
  | 'cast'
  | 'cleanup'
  | 'prepare'
  | 'director'
  | 'research'
  | 'story_profile'
  | 'story';

/**
 * 单集剧本规划的显式协议模式（取代易受字段顺序影响的 JSON 字符串前缀判断）。
 */
export type EpisodePlanFormat = 'full' | 'indexed_script' | 'compact' | 'performance';

export type PromptValidationResult<T> = { ok: true; data: T } | { ok: false; error: string };

export interface PromptRegressionSample<TInput> {
  description: string;
  input: TInput;
  expectedShape: Record<string, unknown>;
}

/**
 * 每个独立提示词模块的统一契约：版本、输入组织、系统提示词、输出 schema、校验规则与离线回归样例。
 */
export interface PromptSpec<TInput, TOutput, TOptions = void> {
  readonly id: string;
  readonly kind: PromptTaskKind;
  readonly version: string;
  readonly buildSystemPrompt: (options?: TOptions) => string;
  readonly formatUserInput: (input: TInput) => string;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly validateOutput: (rawText: string) => PromptValidationResult<TOutput>;
  readonly regressionSample: PromptRegressionSample<TInput>;
}

export interface ResolvedTaskPrompt {
  id: string;
  kind: PromptTaskKind;
  version: string;
  systemPrompt: string;
}

export interface ManuscriptCleanPromptInput {
  candidates: ReadonlyArray<{ index: number; text: string }>;
}

export interface ManuscriptCleanPromptOutput {
  remove: number[];
}

export interface VoiceDesignPromptInput {
  name: string;
  gender: string;
  age: string;
  preview: string;
  work?: unknown;
  storyOutline?: string;
  character?: unknown;
  draft: string;
  request: string;
  actingMemory?: ReadonlyArray<{ guidance: string; evidence: string }>;
}

export interface BookResearchPromptInput {
  title: string;
  author: string;
  evidence: {
    title?: string;
    author?: string;
    url: string;
    excerpt: string;
  };
}

export interface BookResearchPromptOutput {
  found: boolean;
  summary: string;
  outlineMd: string;
  sourceNote: string;
}

/** 仅提供作者提交的资料与前段整理结果，不引入外部检索。 */
export interface StoryProfilePromptInput {
  workTitle: string;
  author: string;
  currentOutlineMd: string;
  source: { part: number; total: number; text: string };
}

export interface StoryOutlinePromptInput {
  workTitle: string;
  author: string;
  synopsis: string;
  currentOutlineMd: string;
  currentDraftMd: string | null;
  characters: ReadonlyArray<{ name: string; roleType: string; storyProfile: string }>;
  recentHistory: ReadonlyArray<{ speaker: string; body: string }>;
  request: string;
}

export interface StoryOutlinePromptOutput {
  reply: string;
  draftOutlineMd: string | null;
}

export interface WorkDiscussionPromptInput {
  workTitle: string;
  synopsis: string;
  recentHistory: ReadonlyArray<{ speaker: string; body: string }>;
  authorRequest: string;
}

export interface CharacterExtractPromptInput {
  workTitle: string;
  mode: 'adapt' | 'faithful' | 'script';
  existingCharacters: ReadonlyArray<{
    id: string;
    name: string;
    roleType: string;
    storyProfile: string;
  }>;
  storyOutline?: string;
  excerpt?: string;
  excerpts?: readonly string[];
}

export interface PerformanceGuideValidationSummary {
  total: number;
  weakLineIds: string[];
  ok: boolean;
}

export interface SoundCueOutput {
  id: string;
  kind: 'sfx' | 'ambience' | 'bgm';
  label: string;
  libraryItemId: string | null;
  startLineId: string;
  endLineId: string | null;
  anchorKind: 'start' | 'middle' | 'end';
  anchorRatio: number | null;
  offsetMs: number;
  waitBeforeLineId: string | null;
  playMode: 'once' | 'loop';
  gainDb: number;
  fadeInMs: number;
  fadeOutMs: number;
}

export interface EpisodePlanPromptOptions {
  planFormat?: EpisodePlanFormat;
}

export interface EpisodePlanPromptInput {
  indexedLines: boolean;
  workTitle: string;
  workSynopsis: string;
  storyOutline: string | null;
  needOpeningOutline: boolean;
  episodeNumber: number;
  episodeTitle: string;
  mode: 'adapt' | 'faithful' | 'script';
  chunkIndex: number;
  totalChunks: number;
  cast: ReadonlyArray<Record<string, unknown>>;
  actingMemory?: ReadonlyArray<{
    characterId: string;
    characterName?: string;
    guidance: string;
    evidence: string;
  }>;
  localSoundLibrary: ReadonlyArray<unknown>;
  previousTail: ReadonlyArray<{ speaker: string; body: string; direction: string | null }>;
  manuscriptChunk: string;
}

export interface DirectorChatPromptInput {
  workTitle: string;
  storyOutline: string | null;
  episodeNumber: number;
  episodeTitle: string;
  mode: 'adapt' | 'faithful' | 'script';
  scriptRev: number;
  directorIntro: string;
  scenes: ReadonlyArray<Record<string, unknown>>;
  characters: ReadonlyArray<Record<string, unknown>>;
  actingMemory?: ReadonlyArray<{
    characterId: string;
    characterName?: string;
    guidance: string;
    evidence: string;
  }>;
  lines: ReadonlyArray<Record<string, unknown>>;
  segments: ReadonlyArray<Record<string, unknown>>;
  soundCues: ReadonlyArray<Record<string, unknown>>;
  selectedLineIds: readonly string[];
  recentHistory: ReadonlyArray<{ speaker: string; body: string }>;
  authorRequest: string;
}

export interface ContextSourceVersions {
  workId?: string;
  episodeId?: string;
  bookRev?: number;
  sourceRev?: number;
  scriptRev?: number;
  chunkIndex?: number;
  totalChunks?: number;
  hasFullBookOutline?: boolean;
  actingMemoryCount?: number;
  historyCount?: number;
  assetCandidateCount?: number;
}

/**
 * 脱敏上下文审计元数据（仅记录来源版本、字节预算与裁剪原因，绝不包含小说全文、密钥或音频数据）。
 */
export interface ContextMeta {
  taskKind: PromptTaskKind;
  promptVersion: string;
  planFormat?: EpisodePlanFormat;
  sources: ContextSourceVersions;
  rawBytes: number;
  finalBytes: number;
  budgetBytes: number;
  trimmedSections: string[];
  sectionBytes: Record<string, number>;
}

export interface BuiltAgentContext {
  payload: string;
  promptVersion: string;
  planFormat?: EpisodePlanFormat;
  meta: ContextMeta;
}

export interface BookContextRecord {
  workId: string;
  title: string;
  author: string;
  synopsis: string;
  outlineMd: string;
  bookRev: number;
  defaultMode: 'adapt' | 'faithful' | 'script';
  provisional: boolean;
}

export interface PreviousTailItem {
  speaker: string;
  body: string;
  direction: string | null;
}

export interface CharacterContextItem {
  gender?: string;
  ageBand?: string;
  id: string;
  name: string;
  roleType: string;
  storyProfile: string;
  aliases: string[];
  voiceId: string | null;
}

export interface PerformanceMemoryEntry {
  characterId: string;
  rev: number;
  guidance: string;
  evidence: string;
  relatedCharacterId: string | null;
}

export interface CharacterVoiceSummary {
  characterId: string;
  voiceId: string;
  voiceName: string;
  gender: string | null;
  ageBand: string | null;
  style: string;
}

export interface VoiceSynthesisConstraints {
  maxRefsPerSegment: number;
  maxSegmentSeconds: number;
}

export interface AssetCandidateItem {
  id: string;
  kind: 'sfx' | 'bgm';
  name: string;
  group: string;
  hint: string;
  assetId: string;
}

export interface ConversationHistoryEntry {
  speaker: string;
  body: string;
}

/** 单步 JSON 任务不开放工具，工具异常由调用方归为无效输出。 */
export type WorkerJsonError = Exclude<Extract<AgentEvent, { type: 'error' }>['code'], 'REPEATED_TOOL'>;

export type WorkerJsonCallResult =
  | { ok: true; text: string; receipt: Receipt; firstResponseMs: number | null; totalMs: number }
  | {
      ok: false;
      code: WorkerJsonError | 'PROCESS_EXIT';
      receipt: Receipt | null;
      firstResponseMs: number | null;
      totalMs: number;
    };
