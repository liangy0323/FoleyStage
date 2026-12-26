import type { SpeechJob, SpeechJobTimings } from '@foleystage/shared';
import type { SpeechConnection } from './settings';

/** 方舟 Files 的自有音色注册结果，仅由主进程通过已获授权的原始回执构造。 */
export interface ArkVoiceFile {
  id: string;
  purpose: 'voice';
  status: string;
  expire_at: number;
  accountScope: string;
  authorized: boolean;
}

/** 豆包语音复刻服务的独立额度快照，不复用方舟账号或音色设计次数。 */
export interface CloneSlot {
  id: string;
  accountScope: string;
  version: string;
  expiresAt: number;
  billing: 'prepaid' | 'postpaid';
  trained: boolean;
  activated: boolean;
  remaining: number | null;
  balanceYuan: number | null;
}

/** 由主进程校验并保存的火山目录资源。 */
export interface ArkSpeakerLinks {
  sampleUrl: string | null;
  avatarUrl: string | null;
}

/** 仅限进程内的传输接口。测试可注入本地应答。 */
export interface SpeechTransport {
  post: (
    config: SpeechConnection,
    action: 'customization' | 'SpeechSynthesizer',
    body: unknown,
    signal: AbortSignal,
    options?: { purpose: 'recording'; onHeaders: () => void }
  ) => Promise<{ status: number; body: unknown }>;
  download: (
    url: string,
    proxy: string | null,
    signal: AbortSignal,
    onBytes?: (bytes: number) => void
  ) => Promise<Buffer>;
}
export interface SpeechRow {
  id: string;
  kind: SpeechJob['kind'];
  state: SpeechJob['state'];
  workspace_id: string;
  model: string;
  input_hash: string;
  manifest_json: string;
  approved_at: number | null;
  expires_at: number;
  created_at: number;
  parent_id: string | null;
  provider_request_id: string | null;
  remote_id: string | null;
  result_asset_id: string | null;
  estimated_micros: number | null;
  actual_micros: number | null;
  receipt_json: string | null;
}
export interface SpeechReceipt {
  usage?: Record<string, number>;
  reason?: string;
  httpStatus?: number | null;
  timings?: SpeechJobTimings;
  /** 只允许系统安全存储加密后的下载凭据，完成即移除。 */
  sealed?: string;
  expires?: number;
  durationMs?: number;
  wave?: number[];
  sourceId?: string;
}
export interface SpeechManifest {
  schemaVersion: 1;
  settings: string;
  requestHash: string;
  previousId?: string;
  retryJobId?: string;
  auditionMicros?: number;
  voice?: string;
  source?: { sha: string; durationMs: number; mime: string };
}
export interface SpeechReply {
  requestId: string | null;
  /** 仅供本地诊断，不能据此决定重试或计费状态。 */
  diagnostic?: string;
  httpStatus?: number;
  remoteId?: string;
  wav?: Buffer;
  url?: string;
  expires?: number;
  usage: Record<string, number>;
  reason?: string;
  error?: 'REJECTED' | 'AUTH' | 'LIMIT' | 'UNKNOWN';
}
