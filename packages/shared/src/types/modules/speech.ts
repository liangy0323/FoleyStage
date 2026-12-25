/** 声线性别（与千问中文声音描述组装对齐） */
export type SpeechVoiceGender = 'male' | 'female' | 'neutral';

/** 听感年龄段（与千问中文声音描述组装对齐） */
export type SpeechVoiceAge = 'youth' | 'young' | 'middle' | 'elder';

/** 语音生成阶段耗时（毫秒，均为真实测得值，缺失则不写） */
export interface SpeechJobTimings {
  waitReceiptMs?: number;
  downloadMs?: number;
  saveMs?: number;
  totalMs?: number;
}

/** 音色设计描述与所选性别/年龄的冲突检测结论 */
export interface VoicePromptConflict {
  hasConflict: boolean;
  kind: 'gender' | 'age' | null;
  message: string | null;
}

/** 清理未采用云端设计候选音色的结果 */
export interface SpeechCandidateCleanupResult {
  cleanedIds: string[];
  skippedIds: string[];
  failures: Array<{ jobId: string; message: string }>;
}

/** 千问只接受明确的制作目标。干声以字节提交，页面没有任意读取本机文件的能力。 */
export type SpeechInput =
  | {
      kind: 'design';
      gender?: SpeechVoiceGender;
      age?: SpeechVoiceAge;
      prompt: string;
      previewText: string;
    }
  | { kind: 'clone'; fileName: string; audio: Uint8Array; normalize: boolean; previewText: string }
  | { kind: 'audition'; voiceId: string; previewText: string }
  | { kind: 'sfx'; prompt: string; seconds: number };

export type SpeechState = 'planned' | 'sending' | 'received' | 'ready' | 'failed' | 'unknown' | 'cancelled';

/** 每一笔请求均可独立核对。回执不含签名地址、密钥、原文或干声。 */
export interface SpeechJob {
  id: string;
  kind: SpeechInput['kind'];
  state: SpeechState;
  workspaceId: string;
  model: string;
  createdAt: number;
  expiresAt: number;
  parentId: string | null;
  requestId: string | null;
  remoteId: string | null;
  hasAudio: boolean;
  durationMs?: number;
  estimatedMicros: number | null;
  actualMicros: number | null;
  usage: Record<string, number>;
  reason: string | null;
  httpStatus?: number | null;
  timings?: SpeechJobTimings;
}

/** 预览本次实际将发生的操作，非 planned 只能查看或复用，不能再次扣费。 */
export interface SpeechPlan {
  job: SpeechJob;
  /** 本次确认覆盖的费用，包含克隆后的首次试镜，不与子任务重复相加。 */
  estimatedMicros: number | null;
  notice: string;
  needsConsent: boolean;
}
export interface SpeechConfirmation {
  jobId: string;
  input: SpeechInput;
  approveCost: true;
  /** 仅在明确接受再次计费与名额风险时，回传被替代的旧任务编号。 */
  retryJobId?: string;
  consentToUpload?: true;
}
export interface SpeechSave {
  jobId: string;
  input: Exclude<SpeechInput, { kind: 'audition' }>;
  name: string;
  profile?: { gender: SpeechVoiceGender; age: SpeechVoiceAge; style: string };
  effect?: { category: string; loop: boolean; keywords: string[] };
}
export interface SpeechAPI {
  plan: (input: SpeechInput, regenerate?: boolean | { retryJobId: string }) => Promise<SpeechPlan>;
  confirm: (confirmation: SpeechConfirmation) => Promise<SpeechJob>;
  cancel: (jobId: string) => Promise<boolean>;
  history: () => Promise<SpeechJob[]>;
  recover: (jobId: string) => Promise<SpeechJob>;
  sample: (target: { voiceId: string } | { jobId: string }) => Promise<Uint8Array>;
  downloadSfx: (target: { jobId: string; name?: string }) => Promise<boolean>;
  save: (candidate: SpeechSave) => Promise<string>;
  cleanupCandidates: (jobIds: readonly string[]) => Promise<SpeechCandidateCleanupResult>;
}
