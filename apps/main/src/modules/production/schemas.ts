import { createHash } from 'node:crypto';
import { z } from 'zod';

/** 旧版千问接口禁止代发方舟请求，方舟作品必须走统一制作入口。 */
export const arkRecordingUnavailable = {
  ok: false as const,
  code: 'PRECHECK' as const,
  message: '此入口仅适用于千问，请从作品的制作页启动火山方舟录音。',
  issues: ['此入口仅适用于千问，请从作品的制作页启动火山方舟录音。'],
  firstIssueLineId: null,
};

export const PENDING_REQUEST_SQL = `SELECT r.id, r.state FROM requests r JOIN quotes q ON q.id = r.quote_id
  WHERE r.state IN ('sending','received','unknown') AND
  (r.input_hash = ? OR (q.work_id = ? AND q.episode_id = ? AND r.segment_id = ?
    AND coalesce(json_extract(r.compiled_input_json, '$.adapterVersion'), 1) < ?))
  LIMIT 1`;

export const DEFAULT_QUOTE_TTL_MS = 10 * 60 * 1000;
export const MAX_REF_DURATION_MS = 30_000;
export const MAX_REF_BYTES = 10 * 1024 * 1024;

export const idSchema = z.string().trim().min(1).max(160);

export const planTrialSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  segmentId: idSchema,
  forceRerecord: z.boolean().optional().default(false),
});

export const confirmTrialSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  quoteId: idSchema,
  approveCost: z.boolean(),
  consentToUpload: z.boolean(),
});

export const cancelQuoteSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  quoteId: idSchema,
});

export const readAudioSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  requestId: idSchema,
});

export const planProduceSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
});

export const confirmProduceSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  baseScriptRev: z.number().int().positive(),
  mode: z.enum(['record_and_mix', 'remix_only']),
  quoteId: idSchema.optional(),
  approveCost: z.boolean().optional().default(false),
  consentToUpload: z.boolean().optional().default(false),
});

export const readMixAudioSchema = z.strictObject({
  workId: idSchema,
  episodeId: idSchema,
  mixRev: z.number().int().positive(),
});

export const hashJson = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
