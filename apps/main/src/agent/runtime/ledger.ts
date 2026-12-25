import { stepUsageJson } from '@/agent/runtime/step-usage';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { AgentRequest, AgentResult, AgentUsage } from '@foleystage/shared';
import { buildVoiceDesignContext, buildWorkDiscussionContext } from '../context';
import { transaction } from '@/infrastructure/database';
import type { ChatConnection, ContextMeta, Receipt, ReadInput } from '@/types';

/**
 * 只将原文的摘要用于判重，原文和连接信息不进入任务表。
 */
export const digest = (input: unknown): string => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const changed = (count: number | bigint): void => {
  if (Number(count) !== 1) throw new Error('STALE');
};

/**
 * 操作与模型、工具分开计量。无作品的音色助手不造空作品，只保留当前窗口的临时结果。
 */
export class AgentLedger {
  readonly usage: AgentUsage = { knownTokens: 0, missing: 0, calls: 0, tools: 0 };
  private readonly workId?: string;
  private revision = 0;
  private step = 0;
  private open = 0;
  private connection?: ChatConnection;
  private phase = 'model';
  private active = false;
  private stepStartedAt = 0;
  private firstResponseMs: number | null = null;
  promptVersion = '';
  contextMeta: ContextMeta | null = null;
  readonly attempt: number;

  constructor(
    private db: DatabaseSync,
    readonly input: AgentRequest,
    readonly previous?: number
  ) {
    this.attempt = (previous ?? 0) + 1;
    if (input.kind === 'discussion') this.workId = input.workId;
  }

  private get id(): string {
    return this.input.operationId;
  }

  private work(): Record<string, unknown> {
    const work = this.db.prepare('SELECT book_rev,title,author,synopsis FROM works WHERE id=?').get(this.workId!);
    if (!work) throw new Error('STALE');
    return work as Record<string, unknown>;
  }

  private ensureCurrent(): void {
    if (
      !this.active ||
      this.work().book_rev !== this.revision ||
      !this.db.prepare("SELECT 1 FROM ai_runs WHERE id=? AND state='running' AND attempt=?").get(this.id, this.attempt)
    )
      throw new Error('STALE');
  }

  existing(): AgentResult | undefined {
    const row = this.db.prepare('SELECT * FROM ai_runs WHERE id=?').get(this.id);
    if (!row) {
      if (this.previous !== undefined) throw new Error('CONFLICT');
      return;
    }
    const base = JSON.parse(String(row.base_json));
    if (
      !this.workId ||
      row.work_id !== this.workId ||
      row.kind !== this.input.kind ||
      row.input_hash !== digest([this.input, base])
    )
      throw new Error('CONFLICT');
    const attempt = Number(row.attempt);
    if (this.previous !== undefined && (this.previous !== attempt || row.state !== 'paused'))
      throw new Error('CONFLICT');
    const stats = this.db
      .prepare(
        `SELECT coalesce(sum(total_tokens),0) AS knownTokens,
      count(*) FILTER (WHERE kind IN ('model','summary') AND total_tokens IS NULL) AS missing,
      count(*) FILTER (WHERE kind IN ('model','summary')) AS calls,
      count(*) FILTER (WHERE kind='tool') AS tools FROM ai_steps WHERE run_id=?`
      )
      .get(this.id);
    Object.assign(this.usage, stats);
    if (this.previous !== undefined) return;
    const ref = { operationId: this.id, attempt, usage: this.usage };
    if (row.state === 'succeeded') {
      const text = this.db
        .prepare('SELECT body FROM conversation WHERE work_id=? AND id=?')
        .get(this.workId, this.id + '/answer')?.body;
      if (typeof text !== 'string') throw new Error('CONFLICT');
      return { ...ref, state: 'succeeded', text };
    }
    return {
      ...ref,
      state: row.state as 'paused' | 'cancelled' | 'failed' | 'running' | 'stale',
      reason: String(row.reason_code ?? row.state),
    };
  }

  begin(config: ChatConnection): string {
    this.connection = config;
    const input = this.input;
    if (input.kind === 'voice_prompt') {
      const built = buildVoiceDesignContext(this.db, input);
      this.promptVersion = built.promptVersion;
      this.contextMeta = built.meta;
      this.active = true;
      return built.payload;
    }
    const built = buildWorkDiscussionContext(this.db, input.workId, input.request);
    if (!built) throw new Error('STALE');
    this.promptVersion = built.promptVersion;
    this.contextMeta = built.meta;
    const work = built.workRow;
    const history = built.history;
    this.revision = built.bookRev;
    const base = {
      schemaVersion: 1,
      bookRev: this.revision,
      modelConfigId: config.id,
      model: config.model,
      contextHash: digest([work, history]),
      effort: config.effort,
      configHash: digest([config.provider, config.model, config.baseUrl, config.proxyUrl, config.proxyMode]),
    };
    const hash = digest([input, base]);
    const now = Date.now();
    if (this.previous === undefined) {
      transaction(this.db, () => {
        this.db
          .prepare(
            `INSERT INTO ai_runs(id,work_id,kind,input_hash,base_json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?)`
          )
          .run(this.id, input.workId, input.kind, hash, JSON.stringify(base), now, now);
        this.db
          .prepare(
            `INSERT INTO conversation(work_id,id,scope,speaker,body,created_at)
        VALUES(?,?,'story','author',?,?)`
          )
          .run(input.workId, this.id + '/ask', input.request, now);
      });
    } else {
      const result = this.db
        .prepare(
          `UPDATE ai_runs SET state='running',attempt=attempt+1,reason_code=NULL,updated_at=max(updated_at,?)
        WHERE id=? AND state='paused' AND attempt=? AND input_hash=?`
        )
        .run(now, this.id, this.previous, hash);
      if (!result.changes) {
        transaction(this.db, () => {
          const stale = this.db
            .prepare(
              `UPDATE ai_runs SET state='stale',reason_code='STALE',updated_at=max(updated_at,?)
          WHERE id=? AND state='paused' AND attempt=?`
            )
            .run(now, this.id, this.attempt - 1);
          if (stale.changes) this.removeQuestion();
        });
        throw new Error('STALE');
      }
      this.step = Number(this.db.prepare('SELECT max(step_no) AS n FROM ai_steps WHERE run_id=?').get(this.id)?.n ?? 0);
    }
    this.active = true;
    return built.payload;
  }

  private insertStep(kind: 'model' | 'summary' | 'tool'): number {
    this.ensureCurrent();
    const tool = kind === 'tool';
    const config = this.connection!;
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO ai_steps(run_id,step_no,attempt,phase,chunk_key,kind,provider,model,tool_name,prompt_version,context_meta_json,started_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`
      )
      .run(
        this.id,
        ++this.step,
        this.attempt,
        this.phase,
        'turn',
        kind,
        tool ? null : config.provider,
        tool ? null : config.model,
        tool ? 'readWork' : null,
        tool ? null : this.promptVersion || null,
        tool ? null : this.contextMeta ? JSON.stringify(this.contextMeta) : null,
        now
      );
    return this.step;
  }

  startCall(phase: 'model' | 'summary'): void {
    if (this.open || !this.active) throw new Error('INVALID_OUTPUT');
    this.phase = phase;
    this.stepStartedAt = Date.now();
    this.firstResponseMs = null;
    this.open = this.workId ? this.insertStep(phase) : 1;
    this.usage.calls++;
  }

  markFirstResponse(): void {
    if (this.open && this.firstResponseMs === null && this.stepStartedAt > 0) {
      this.firstResponseMs = Math.max(0, Date.now() - this.stepStartedAt);
    }
  }

  record(receipt: Receipt, failed: boolean): void {
    if (!this.open) throw new Error('INVALID_OUTPUT');
    if (this.workId) {
      changed(
        this.db
          .prepare(
            `UPDATE ai_steps SET state=?,finished_at=max(started_at,?),request_id=?,input_tokens=?,
        output_tokens=?,total_tokens=?, context_meta_json=json_set(coalesce(context_meta_json,'{}'),'$.usage',json(?)), first_response_ms=?,error_code=? WHERE run_id=? AND step_no=? AND attempt=? AND state='running'`
          )
          .run(
            failed ? 'failed' : 'succeeded',
            Date.now(),
            receipt.requestId,
            receipt.input,
            receipt.output,
            receipt.total,
            stepUsageJson(receipt),
            this.firstResponseMs,
            failed ? 'CALL_FAILED' : null,
            this.id,
            this.open,
            this.attempt
          ).changes
      );
    }
    if (receipt.total === null) this.usage.missing++;
    else this.usage.knownTokens += receipt.total;
    this.open = 0;
  }

  read({ section, page }: ReadInput): string {
    if (!this.workId || !this.open || this.phase !== 'model') throw new Error('INVALID_OUTPUT');
    const number = this.insertStep('tool');
    this.usage.tools++;
    const data =
      section === 'outline'
        ? this.db
            .prepare('SELECT substr(outline_md,?,4000) AS outline FROM works WHERE id=?')
            .get(page * 4000 + 1, this.workId)
        : this.db
            .prepare(
              `SELECT name,role_type,substr(story_profile,1,500) AS profile FROM characters
        WHERE work_id=? ORDER BY id LIMIT 12 OFFSET ?`
            )
            .all(this.workId, page * 12);
    changed(
      this.db
        .prepare(
          `UPDATE ai_steps SET state='succeeded',finished_at=max(started_at,?)
      WHERE run_id=? AND step_no=? AND attempt=? AND state='running'`
        )
        .run(Date.now(), this.id, number, this.attempt).changes
    );
    if (Array.isArray(data)) return data.length ? JSON.stringify(data) : '';
    return String(data?.outline ?? '').trim();
  }

  private removeQuestion(): void {
    this.db
      .prepare("DELETE FROM conversation WHERE work_id=? AND id=? AND speaker='author'")
      .run(this.workId!, this.id + '/ask');
  }

  finish(state: AgentResult['state'], reason: string | null, text?: string): void {
    if (!this.active) return;
    if (this.workId)
      transaction(this.db, () => {
        const now = Date.now();
        if (state === 'succeeded') {
          if (this.open || !text) throw new Error('INVALID_OUTPUT');
          this.ensureCurrent();
          const insert = this.db.prepare(`INSERT INTO conversation(work_id,id,scope,speaker,body,created_at)
          VALUES(?,?,'story',?,?,?)`);
          insert.run(this.workId!, this.id + '/answer', 'assistant', text, now);
        } else if (state !== 'paused') this.removeQuestion();
        this.db
          .prepare(
            `UPDATE ai_steps SET state=?,finished_at=max(started_at,?),error_code=?
        WHERE run_id=? AND attempt=? AND state='running'`
          )
          .run(state === 'cancelled' ? 'cancelled' : 'interrupted', now, reason, this.id, this.attempt);
        changed(
          this.db
            .prepare(
              `UPDATE ai_runs SET state=?,reason_code=?,updated_at=max(updated_at,?)
        WHERE id=? AND attempt=? AND state='running'`
            )
            .run(state, reason, now, this.id, this.attempt).changes
        );
      });
    if (this.open) this.usage.missing++;
    this.active = false;
  }
}
