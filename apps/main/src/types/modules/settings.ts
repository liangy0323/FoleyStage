import type { ChatModelSettings, ServiceProxy } from '@foleystage/shared';

/**
 * 主进程持有的加密边界，离线测试注入隔离实现。
 */
export interface SecretCodec {
  encrypt: (plain: string) => Promise<Buffer>;
  decrypt: (encrypted: Buffer) => Promise<string>;
}

/**
 * 私有的请求快照。只交给连接检测或后续受信任的任务进程。
 */
export type ChatConnection = ChatModelSettings & { apiKey: string; proxyUrl: string | null };
export interface SpeechConnection extends ServiceProxy {
  workspaceId: string;
  apiKey: string;
  proxyUrl: string | null;
}

/** 主进程内部使用的北京配音连接。方舟密钥每次替换后重新划分本地授权范围。 */
export type RecordingConnection =
  | (SpeechConnection & { engine: 'qwen'; service: 'bailian'; accountScope: string })
  | (ServiceProxy & {
      engine: 'ark';
      service: 'volcengine-ark';
      accountScope: string;
      apiKey: string;
      proxyUrl: string | null;
    });
