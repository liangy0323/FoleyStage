import path from 'node:path';
import { z } from 'zod';
import { MODEL_PRESETS } from '@foleystage/shared';
import type { ConnectionCheck, ServiceProxy, SettingsChange } from '@foleystage/shared';

/**
 * 仅允许这类固定文案穿过 IPC。第三方错误可能包含原始地址或请求头。
 */
export class SettingsError extends Error {}

const provider = z.enum(Object.keys(MODEL_PRESETS) as (keyof typeof MODEL_PRESETS)[]);
const id = z.string().trim().min(1).max(128);
const model = z.string().trim().min(1).max(120);
const proxy = {
  proxyMode: z.enum(['direct', 'global', 'custom']),
  customProxyUrl: z.string().trim().max(2048),
};
const apiKey = z
  .string()
  .trim()
  .max(8192)
  .regex(/^[\x21-\x7E]*$/)
  .optional();
const fields = z.strictObject({ model, baseUrl: z.string().trim().min(1).max(2048), apiKey, ...proxy });
const speech = z.strictObject({ workspaceId: z.string().trim().min(1).max(2048), apiKey, ...proxy });
const preferences = z
  .strictObject({
    workRoot: z
      .string()
      .trim()
      .max(4096)
      .refine((v) => !v.includes('\0')),
    exportFormat: z.enum(['wav', 'mp3_320', 'flac', 'stems']),
    loudnessTarget: z.union([z.literal(-16), z.literal(-14), z.null()]),
    withLrc: z.boolean(),
    skipStartupCheck: z.boolean(),
  })
  .partial();
const change = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('addModel'), provider, label: z.string().trim().max(60), fields }),
  z.strictObject({ type: z.literal('updateModel'), id, fields: fields.partial() }),
  z.strictObject({ type: z.literal('removeModel'), id }),
  z.strictObject({ type: z.literal('activateModel'), id }),
  z.strictObject({
    type: z.literal('setEffort'),
    id,
    model,
    effort: z.enum(['off', 'on', 'low', 'medium', 'high', 'xhigh', 'max']).nullable(),
  }),
  z.strictObject({ type: z.literal('saveSpeech'), draft: speech }),
  z.strictObject({
    type: z.literal('saveArk'),
    draft: z.strictObject({
      apiKey,
      ...proxy,
      accessKeys: z
        .strictObject({
          accessKeyId: z
            .string()
            .trim()
            .regex(/^[A-Za-z0-9_+=.-]{1,256}$/),
          secretAccessKey: z
            .string()
            .trim()
            .min(1)
            .max(512)
            .regex(/^[\x21-\x7E]+$/),
        })
        .optional(),
    }),
  }),
  z.strictObject({ type: z.literal('syncArkSpeakers') }),
  z.strictObject({ type: z.literal('removeArk') }),
  z.strictObject({ type: z.literal('globalProxy'), url: z.string().trim().max(2048) }),
  z.strictObject({ type: z.literal('preferences'), patch: preferences }),
]);
const probe = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('model'), id }),
  z.strictObject({ type: z.literal('speech'), draft: speech.optional() }),
]);

/**
 * 严格校验预加载传来的对象，不回显 Zod 可能携带的用户输入。
 */
export const parseChange = (raw: unknown): SettingsChange => {
  const result = change.safeParse(raw);
  if (!result.success) throw new SettingsError('设置内容不完整或格式有误，请检查后重试。');
  return result.data;
};

export const parseProbe = (raw: unknown): ConnectionCheck => {
  const result = probe.safeParse(raw);
  if (!result.success) throw new SettingsError('请检查待测试的服务配置。');
  return result.data;
};

/**
 * 不接受地址中的凭据、查询串和锚点，防止跟随普通设置明文保存。
 */
export const httpAddress = (value: string, isProxy = false): string => {
  const error = new SettingsError(
    isProxy ? '请填写有效的 HTTP 或 HTTPS 代理地址。' : '请填写有效的 HTTP 或 HTTPS 接口地址。'
  );
  if (!/^https?:\/\//i.test(value) || /[\s\\?#]/.test(value) || !URL.canParse(value)) throw error;
  const url = new URL(value);
  if (url.username || url.password || (isProxy && url.pathname !== '/')) throw error;
  return url.href.replace(/\/+$/, '');
};

/**
 * 北京空间仅取单一域名标签，测试永远从固定的百炼域名构造地址。
 */
export const workspaceId = (input: string): string => {
  const raw = input.trim().toLowerCase();
  const name = raw.match(/^https:\/\/([a-z0-9-]+)\.cn-beijing\.maas\.aliyuncs\.com(?:\/[^?#\\]*)?$/)?.[1] ?? raw;
  if (name.startsWith('sk-') || !/^(?=.*[a-z])[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name))
    throw new SettingsError('请填写北京业务空间 ID 或完整的北京业务空间地址，不能使用 API Key 的数字 ID。');
  return name;
};

/**
 * 只解析当前服务的代理。全局配置为空时不静默退回直连。
 */
export const resolveProxy = (service: ServiceProxy, globalUrl: string): string | null => {
  if (service.proxyMode === 'direct') return null;
  if (service.proxyMode === 'global' && !globalUrl) throw new SettingsError('请先在网络代理中填写全局代理地址。');
  return httpAddress(service.proxyMode === 'global' ? globalUrl : service.customProxyUrl, true);
};

export const normalizeWorkRoot = (input: string): string => {
  const value = input.trim() || 'D:\\FoleyStage';
  const parser = path.win32.isAbsolute(value) && !value.startsWith('/') ? path.win32 : path.posix;
  if (!parser.isAbsolute(value)) throw new SettingsError('请填写完整的工作目录。');
  const normalized = parser.normalize(value);
  return normalized === parser.parse(normalized).root ? normalized : normalized.replace(/[\\/]+$/, '');
};
