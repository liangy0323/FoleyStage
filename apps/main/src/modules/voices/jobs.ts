import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  VOICE_RATES,
  compileVoiceDesignPrompt,
  type SpeechInput,
  type SpeechJob,
  type SpeechPlan,
} from '@foleystage/shared';
import type { SpeechManifest, SpeechReceipt, SpeechRow } from '@/types';
import { hash, sha, SpeechError } from '@/infrastructure/audio';
import { NEXT, PLUS } from './qwen';

const text = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .refine((s) => [...s].length >= min && [...s].length <= max && !s.includes('\0'));
const design = z.strictObject({
  kind: z.literal('design'),
  gender: z.enum(['male', 'female', 'neutral']).optional(),
  age: z.enum(['youth', 'young', 'middle', 'elder']).optional(),
  prompt: text(500),
  previewText: text(200, 15),
});
const clone = z.strictObject({
  kind: z.literal('clone'),
  fileName: text(256).refine((s) => !/[/\\:]/.test(s) && /\.(wav|mp3|m4a)$/i.test(s)),
  audio: z
    .instanceof(Uint8Array)
    .refine((a) => a.byteLength > 0 && a.byteLength <= 10485760)
    .transform((a) => Uint8Array.from(a)),
  normalize: z.boolean(),
  previewText: text(200),
});
const audition = z.strictObject({ kind: z.literal('audition'), voiceId: text(256), previewText: text(200) });
const sfx = z.strictObject({
  kind: z.literal('sfx'),
  prompt: text(500),
  seconds: z.int().min(1).max(120),
});
export const inputSchema = z.discriminatedUnion('kind', [design, clone, audition, sfx]);
export const confirmSchema = z.strictObject({
  jobId: z.uuid(),
  input: inputSchema,
  approveCost: z.literal(true),
  retryJobId: z.uuid().optional(),
  consentToUpload: z.literal(true).optional(),
});
export const saveSchema = z.strictObject({
  jobId: z.uuid(),
  input: z.discriminatedUnion('kind', [design, clone, sfx]),
  name: text(128),
  profile: z
    .strictObject({
      gender: z.enum(['male', 'female', 'neutral']),
      age: z.enum(['youth', 'young', 'middle', 'elder']),
      style: z.string().trim().max(500),
    })
    .optional(),
  effect: z.strictObject({ category: text(80), loop: z.boolean(), keywords: z.array(text(64)).max(50) }).optional(),
});
export const sampleSchema = z.union([z.strictObject({ jobId: z.uuid() }), z.strictObject({ voiceId: text(256) })]);

/**
 * 计算影响实际声音生成的请求身份指纹：
 * - design 纳入真正参与生成的 gender、age、组装后的 voice_prompt 与试镜台词（不含本地音色名称）；
 * - clone 只与音频字节与归一化参数相关；
 * - audition 与目标云端音色和试镜台词相关。
 */
export const identity = (input: SpeechInput, voice?: string): string => {
  if (input.kind === 'clone') return hash(['clone', sha(input.audio), input.normalize]);
  if (input.kind === 'audition') return hash(['audition', voice, input.previewText]);
  if (input.kind === 'design' && (input.gender || input.age)) {
    return hash([
      'design',
      input.gender ?? null,
      input.age ?? null,
      compileVoiceDesignPrompt({ gender: input.gender, age: input.age, prompt: input.prompt }),
      input.previewText,
    ]);
  }
  return hash(input);
};

export const requestHash = (input: SpeechInput): string =>
  input.kind === 'clone' ? hash([identity(input), input.previewText]) : identity(input);

export const receiptOf = (row: SpeechRow): SpeechReceipt => JSON.parse(row.receipt_json ?? '{}');
export const manifestOf = (row: SpeechRow): SpeechManifest => JSON.parse(row.manifest_json);

export const publicJob = (row: SpeechRow): SpeechJob => {
  const receipt = receiptOf(row);
  const expiredDownload =
    (row.kind === 'sfx' || row.kind === 'audition') &&
    row.state === 'received' &&
    (!receipt.sealed || (receipt.expires && receipt.expires * 1000 <= Date.now()));
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    model: row.model,
    kind: row.kind,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    parentId: row.parent_id,
    requestId: row.provider_request_id,
    remoteId: row.remote_id,
    hasAudio: !!row.result_asset_id,
    durationMs: receipt.durationMs,
    estimatedMicros: row.estimated_micros,
    actualMicros: row.actual_micros,
    usage: receipt.usage ?? {},
    reason: expiredDownload ? 'DOWNLOAD_EXPIRED' : (receipt.reason ?? null),
    httpStatus: receipt.httpStatus ?? null,
    ...(receipt.timings ? { timings: receipt.timings } : {}),
  };
};

/** 北京公开单价只作预算，实际金额无账单依据时留空。 */
export const describe = (row: SpeechRow): SpeechPlan => {
  const job = publicJob(row);
  const needsConsent = row.kind === 'clone' && job.state === 'planned';
  const estimatedMicros = job.state !== 'planned' ? 0 : (manifestOf(row).auditionMicros ?? job.estimatedMicros);
  const cost =
    estimatedMicros == null
      ? '费用待核对，实际以百炼账单为准。'
      : '约 ' +
        Math.round(estimatedMicros / VOICE_RATES.plusMicrosPerUnit) +
        ' 个计费字符，按每万字符 ' +
        VOICE_RATES.plusMicrosPerUnit / 100 +
        ' 元估算约 ' +
        (estimatedMicros / 1000000).toFixed(5) +
        ' 元。正式配音另计，实际以百炼账单为准。';
  const notice =
    job.state !== 'planned'
      ? {
          ready: '已有结果，可直接复用。',
          unknown: '结果未知，请核对百炼账单及音色目录，不会自动重发。',
          received: '已收到回执，只需重新下载。',
          sending: '相同内容正在生成。',
          failed: '请求未完成，请核对记录后重试。',
          cancelled: '操作已取消。',
        }[job.state]
      : job.kind === 'design'
        ? '上传声音描述和试镜台词，创建云端音色并占用名额，随创建返回样音。创建免费。'
        : job.kind === 'clone'
          ? '上传干声创建云端音色并占用名额，随后用试镜台词合成一次。请确认原声属于本人或已获授权。创建免费，试镜' +
            cost
          : job.kind === 'sfx'
            ? '百炼按实际用量计费，费用以账单为准。'
            : '提交音色和试镜台词合成一次。' + cost;
  return { job, notice, needsConsent, estimatedMicros };
};

export class SpeechLedger {
  constructor(readonly db: DatabaseSync) {}

  settings(): { workspace: string; root: string; signature: string } {
    const row = this.db
      .prepare(
        "SELECT workspace_id,speech_secret_ref,speech_proxy_mode,speech_proxy_address,CASE WHEN speech_proxy_mode='global' THEN global_proxy END AS proxy,work_root FROM preferences WHERE id=1"
      )
      .get()!;
    return { workspace: String(row.workspace_id ?? ''), root: String(row.work_root), signature: hash(row) };
  }

  row(id: string): SpeechRow {
    const row = this.db.prepare('SELECT * FROM generation_jobs WHERE id=?').get(id);
    if (!row) throw new SpeechError('没有找到这次生成记录。');
    return row as unknown as SpeechRow;
  }

  history(): SpeechJob[] {
    return (
      this.db
        .prepare(
          "SELECT * FROM generation_jobs WHERE state NOT IN ('planned','cancelled') ORDER BY created_at DESC,rowid DESC"
        )
        .all() as unknown as SpeechRow[]
    ).map(publicJob);
  }

  previous(kind: SpeechJob['kind'], digest: string): SpeechRow | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM generation_jobs WHERE workspace_id=? AND model=? AND kind=?
   AND (input_hash=? OR (kind IN ('sfx','design') AND json_extract(manifest_json,'$.requestHash')=?))
   AND state IN ('sending','received','unknown','ready')
   AND NOT EXISTS(SELECT 1 FROM voices v JOIN voice_cloud_deletions d ON d.voice_id=v.id WHERE v.job_id=generation_jobs.id)
   AND NOT EXISTS(SELECT 1 FROM job_cloud_deletions d WHERE d.job_id=generation_jobs.id)
   ORDER BY state='sending' DESC,rowid DESC LIMIT 1`
      )
      .get(this.settings().workspace, kind === 'sfx' ? NEXT : PLUS, kind, digest, digest);
    return row as unknown as SpeechRow | undefined;
  }

  create(input: SpeechInput, manifest: SpeechManifest, parent?: SpeechRow): SpeechRow {
    const now = Date.now(),
      id = randomUUID();
    const estimate =
      input.kind === 'sfx'
        ? null
        : input.kind === 'design'
          ? 0
          : [...input.previewText].reduce((n, c) => n + (c.charCodeAt(0) > 127 ? 2 : 1), 0) *
            VOICE_RATES.plusMicrosPerUnit;
    const scopedVariantHash =
      (input.kind === 'sfx' || input.kind === 'design') && manifest.previousId
        ? hash([manifest.requestHash, manifest.previousId])
        : identity(input, manifest.voice);
    this.db
      .prepare(
        `INSERT INTO generation_jobs(id,kind,parent_id,workspace_id,model,input_hash,manifest_json,expires_at,created_at,estimated_micros)
    VALUES(?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        id,
        input.kind,
        parent?.id ?? null,
        this.settings().workspace,
        input.kind === 'sfx' ? NEXT : PLUS,
        scopedVariantHash,
        JSON.stringify(input.kind === 'clone' ? { ...manifest, auditionMicros: estimate } : manifest),
        now + 300000,
        now,
        input.kind === 'clone' ? 0 : estimate
      );
    return this.row(id);
  }

  /** 状态抢占在网络调用前完成。相同内容的其他报价即使确认也不能并发发出。 */
  claim(row: SpeechRow, receipt: SpeechReceipt): void {
    // 整集音效使用同一次确认的时间。独立任务没有关联的在执行制作单，仍按当前时间核价。
    const run =
      row.kind === 'sfx'
        ? this.db
            .prepare(
              `SELECT r.approved_at FROM production_run_effects f JOIN production_runs r ON r.id=f.run_id
       JOIN episodes e ON e.id=r.episode_id AND e.work_id=r.work_id
       WHERE f.generation_job_id=? AND f.state='sending' AND r.state='running_sfx'
         AND r.workspace_id=? AND r.approved_at<r.expires_at
         AND r.current_script_rev=e.script_rev AND e.archived_at IS NULL`
            )
            .get(row.id, row.workspace_id)
        : undefined;
    const now = Number(run?.approved_at ?? Date.now());
    const manifest = manifestOf(row);
    if (row.expires_at <= now || manifest.settings !== this.settings().signature)
      throw new SpeechError('报价已过期或语音配置已变更，请重新确认。');
    const lookupDigest = row.kind === 'sfx' || row.kind === 'design' ? manifest.requestHash : row.input_hash;
    const prior = this.previous(row.kind, lookupDigest);
    const retry =
      (row.kind === 'sfx' || row.kind === 'design') &&
      Boolean(manifest.retryJobId) &&
      prior?.id === manifest.retryJobId;
    if (
      prior?.id !== manifest.previousId ||
      (retry ? prior?.state !== 'unknown' && prior?.state !== 'received' : prior && prior.state !== 'ready')
    )
      throw new SpeechError('已有相同的请求，请先核对结果。');
    const update = this.db
      .prepare(
        "UPDATE generation_jobs SET state='sending',approved_at=?,consent_at=?,receipt_json=? WHERE id=? AND state='planned'"
      )
      .run(now, row.kind === 'clone' ? now : null, JSON.stringify(receipt), row.id);
    if (!update.changes) throw new SpeechError('本次确认已失效。');
  }

  cancel(id: string): boolean {
    return !!this.db.prepare("UPDATE generation_jobs SET state='cancelled' WHERE id=? AND state='planned'").run(id)
      .changes;
  }

  record(
    row: SpeechRow,
    state: 'unknown' | 'received' | 'failed',
    receipt: SpeechReceipt,
    requestId: string | null = null,
    remoteId: string | null = null
  ): SpeechRow {
    this.db
      .prepare(
        "UPDATE generation_jobs SET state=?,provider_request_id=?,remote_id=?,receipt_json=? WHERE id=? AND state='sending'"
      )
      .run(state, requestId, remoteId, JSON.stringify(receipt), row.id);
    return this.row(row.id);
  }

  ready(row: SpeechRow, asset: string | null, receipt: SpeechReceipt): SpeechRow {
    const result = this.db
      .prepare(
        "UPDATE generation_jobs SET state='ready',result_asset_id=?,receipt_json=? WHERE id=? AND state='received'"
      )
      .run(asset, JSON.stringify(receipt), row.id);
    if (!result.changes) throw new SpeechError('任务状态已改变。');
    return this.row(row.id);
  }
}
