/** 千问只接受明确的制作目标。干声以字节提交，页面没有任意读取本机文件的能力。 */
export type SpeechInput =
  | { kind: 'design'; prompt: string; previewText: string }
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
  /** 仅在明确接受再次计费时，回传被替代的音效任务。 */
  retryJobId?: string;
  consentToUpload?: true;
}
export interface SpeechSave {
  jobId: string;
  input: Exclude<SpeechInput, { kind: 'audition' }>;
  name: string;
  profile?: { gender: 'male' | 'female' | 'neutral'; age: 'youth' | 'young' | 'middle' | 'elder'; style: string };
  effect?: { category: string; loop: boolean; keywords: string[] };
}
export interface SpeechBuiltin {
  id: string;
  remoteId: string;
  name: string;
  gender: 'male' | 'female';
  model: string;
}
export interface SpeechAPI {
  builtins: () => Promise<SpeechBuiltin[]>;
  plan: (input: SpeechInput, regenerate?: boolean | { retryJobId: string }) => Promise<SpeechPlan>;
  confirm: (confirmation: SpeechConfirmation) => Promise<SpeechJob>;
  cancel: (jobId: string) => Promise<boolean>;
  history: () => Promise<SpeechJob[]>;
  recover: (jobId: string) => Promise<SpeechJob>;
  sample: (target: { voiceId: string } | { jobId: string }) => Promise<Uint8Array>;
  downloadSfx: (target: { jobId: string; name?: string }) => Promise<boolean>;
  save: (candidate: SpeechSave) => Promise<string>;
}
