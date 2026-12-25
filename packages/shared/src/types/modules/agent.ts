import type { ThinkingEffort } from './settings';

/**
 * 发送时的选择用于检测设置竞态。地址、密钥、工具权限均由主进程提供。
 */
export interface AgentSelection {
  /**
   * 设置记录标识
   */
  providerId: string;
  /**
   * 模型名称
   */
  model: string;
  /**
   * 用户选择，空值沿用模型默认
   */
  effort: ThinkingEffort | null;
}

/**
 * 作品讨论只读，声音整理仅返回本次会话的候选描述。
 */
export type AgentRequest = AgentSelection & { operationId: string; request: string } & (
    | { kind: 'discussion'; workId: string }
    | {
        kind: 'voice_prompt';
        name: string;
        gender: string;
        age: string;
        preview: string;
        draft: string;
        character?: { workId: string; id: string };
        roleDraft?: { workId?: string; title: string; profile: string; evidence: string; outline: string };
      }
  );

/**
 * 停止和事件按任务及轮次隔离，拒绝旧窗口的迟到操作。
 */
export interface AgentRef {
  /**
   * 作者本次操作的唯一编号
   */
  operationId: string;
  /**
   * 首轮从 1 开始，显式继续后递增
   */
  attempt: number;
}

/**
 * 只传正文增量和真实执行状态，不传思维链、工具原文或密钥。
 */
export type AgentProgress = AgentRef & {
  phase: 'model' | 'tool' | 'summary';
  status: 'running' | 'thinking' | 'streaming' | 'succeeded' | 'failed' | 'cancelled';
  completed: number;
  total: number | null;
  delta?: string;
};

/**
 * 汇总已知用量，未知单独计次，避免把服务商漏报当成零消耗。
 */
export type AgentUsage = { knownTokens: number; missing: number; calls: number; tools: number };
/**
 * 仅成功结果可供采纳。暂停时保留原操作标识以便显式继续。
 */
export type AgentResult = AgentRef & { usage: AgentUsage } & (
    | { state: 'succeeded'; text: string }
    | { state: 'running' | 'paused' | 'failed' | 'cancelled' | 'stale'; reason: string }
  );

/**
 * 受控业务入口，开始和继续在本轮结束后返回，运行期间由进度事件送达正文。
 */
export interface AgentAPI {
  /**
   * 列出本剧可继续的讨论，不重发任何请求。
   */
  pending: (workId: string) => Promise<Array<{ input: AgentRequest; attempt: number }>>;
  /**
   * 发起单轮任务
   */
  start: (input: AgentRequest) => Promise<AgentResult>;
  /**
   * 仅恢复匹配原始输入的暂停任务
   */
  resume: (input: AgentRequest, attempt: number) => Promise<AgentResult>;
  /**
   * 停止一个指定轮次
   */
  stop: (target: AgentRef) => Promise<boolean>;
  /**
   * 监听进度并返回注销方法
   */
  onProgress: (listener: (progress: AgentProgress) => void) => () => void;
}
