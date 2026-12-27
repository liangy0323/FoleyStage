import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { it } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';

const require = createRequire(import.meta.url);
const { createStudioTaskManager } = require('../../dist/modules/studio-tasks/index.js');
const {
  ensureStudioTasks,
  hasActiveStudioTask,
  deleteEpisodeTasks,
} = require('../../dist/modules/studio-tasks/repository.js');
const { taskStatus } = require('../../dist/infrastructure/jobs/task-status.js');
const { readRecentDiagnostics } = require('../../dist/infrastructure/logging/index.js');
const {
  hasUnsettledReceipts,
  UNSETTLED_EPISODES_SQL,
  receiptScope,
} = require('../../dist/modules/works/unsettled-receipts.js');
const { assertNoUnsettledReceipts } = require('../../dist/modules/works/delete-episode.js');

const prepare = (episodeId) => ({ mode: 'prepare', input: { workId: 'work', episodeId, operationId: randomUUID() } });
const produce = (episodeId, mode = 'record') => ({
  mode,
  input: { workId: 'work', episodeId, jobId: 'job-' + episodeId, approveCost: true, consentToUpload: true },
});
const output = (episodeId) => ({
  mode: 'export',
  input: {
    workId: 'work',
    episodeId,
    operationId: randomUUID(),
    mixRev: 1,
    format: 'wav',
    destinationDir: 'test',
    loudnessLufs: null,
    withLrc: false,
  },
});
const control = (tasks, task, action) => tasks.control({ id: task.id, attempt: task.attempt, action });
const setup = (t) => {
  const db = new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE works(id TEXT PRIMARY KEY,title TEXT);
    INSERT INTO works VALUES ('work','测试作品');
    CREATE TABLE episodes(work_id TEXT,id TEXT,number INTEGER,title TEXT,script_rev INTEGER,mix_rev INTEGER,archived_at INTEGER,PRIMARY KEY(work_id,id));
    INSERT INTO episodes VALUES ('work','a',1,'第一集',NULL,NULL,NULL),('work','b',2,'第二集',NULL,NULL,NULL),
      ('work','c',3,'第三集',NULL,NULL,NULL),('work','d',4,'第四集',1,1,NULL),('work','e',5,'第五集',1,1,NULL);
    CREATE TABLE requests(quote_id TEXT,state TEXT);
    CREATE TABLE quotes(id TEXT,work_id TEXT,episode_id TEXT);
    CREATE VIEW request_scope AS SELECT q.work_id,q.episode_id,r.state FROM requests r JOIN quotes q ON r.quote_id=q.id;
    CREATE TABLE production_runs(id TEXT,work_id TEXT,episode_id TEXT,approved_at INTEGER,state TEXT);
    CREATE TABLE production_run_effects(run_id TEXT,state TEXT,generation_job_id TEXT,retry_job_id TEXT);
    CREATE TABLE generation_jobs(id TEXT,state TEXT,approved_at INTEGER,kind TEXT,workspace_id TEXT,model TEXT,manifest_json TEXT,input_hash TEXT);
    CREATE TABLE ai_runs(id TEXT,work_id TEXT,episode_id TEXT,kind TEXT,state TEXT);
    CREATE TABLE episode_speaker_reviews(work_id TEXT,episode_id TEXT,script_rev INTEGER,flagged_count INTEGER);
    CREATE TABLE mixes(work_id TEXT,episode_id TEXT,rev INTEGER,script_rev INTEGER);`);
  ensureStudioTasks(db);
  const events = [];
  const prepared = [];
  const checkpoints = new Map();
  const stopped = [];
  const submissions = [];
  const plans = new Map();
  const exports = [];
  let onProduction;
  const service = {
    subscribeProductionJobEvents(listener) {
      onProduction = listener;
      return () => {
        onProduction = undefined;
      };
    },
    async get(_workId, episodeId) {
      return {
        episode: { scriptRev: db.prepare('SELECT script_rev FROM episodes WHERE id=?').get(episodeId)?.script_rev },
        speakerReview: { flaggedCount: 3 },
        pendingPrepareRun: checkpoints.get(episodeId),
      };
    },
    prepare(input, report) {
      return new Promise((resolve) => {
        const update = (completedChunks = 1, status = 'running') =>
          report({
            ...input,
            status,
            attempt: (input.resumeAttempt ?? 0) + 1,
            completedChunks,
            totalChunks: 4,
            stepIndex: 0,
            draft: { excerpt: '只在订阅中展示' },
          });
        const complete = () => {
          db.prepare('UPDATE episodes SET script_rev=1 WHERE id=?').run(input.episodeId);
          resolve({ state: 'succeeded', scriptRev: 1 });
        };
        prepared.push({ input, update, complete, resolve });
        update();
      });
    },
    stopPrepare({ operationId }) {
      stopped.push(operationId);
      return true;
    },
    getProductionJob(jobId) {
      const episodeId = jobId.slice(4);
      return {
        workId: 'work',
        episodeId,
        jobId,
        mode: episodeId === 'e' ? 'remix_only' : 'record_and_mix',
        scope: 'episode',
        state: 'planned',
      };
    },
    async confirmProductionJob(input) {
      submissions.push(input.jobId);
      if (plans.has(input.jobId)) return plans.get(input.jobId);
      return {
        ok: true,
        snapshot: {
          ...service.getProductionJob(input.jobId),
          seq: 1,
          state: 'running_speech',
          doneEffects: 0,
          totalEffects: 0,
          doneSegments: 0,
          totalSegments: 1,
        },
      };
    },
    stopProductionJob() {
      return true;
    },
    cancelProductionJob() {
      return true;
    },
    exportMix(input, control) {
      taskStatus('核对目录与混音版本');
      return new Promise((resolve, reject) => {
        control.signal.addEventListener('abort', () => reject(new Error('cancelled')));
        exports.push({ input, commit: control.onCommit, complete: () => resolve({ exportRecord: { id: 'output' } }) });
      });
    },
  };
  const boot = () => createStudioTaskManager(db, service, (task) => events.push(structuredClone(task)));
  let tasks = boot();
  t.after(() => {
    tasks.dispose();
    db.close();
  });
  const settle = (job, state, seq = 2) =>
    onProduction({
      type: 'settled',
      seq,
      snapshot: {
        ...service.getProductionJob(job),
        seq,
        state,
        mixRev: state === 'succeeded' ? 1 : null,
        doneEffects: 0,
        totalEffects: 0,
        doneSegments: 1,
        totalSegments: 1,
        currentScriptRev: 1,
        message: state,
      },
    });
  return {
    db,
    tasks,
    service,
    prepared,
    submissions,
    plans,
    exports,
    events,
    settle,
    checkpoints,
    stopped,
    restart() {
      tasks.dispose();
      tasks = boot();
      return tasks;
    },
  };
};

it('同集去重、同类先进先出，取消排队不派发，停止后等待业务结算才腾出位置', async (t) => {
  const { db, tasks, prepared } = setup(t);
  const first = tasks.start(prepare('a'));
  assert.equal(tasks.start(prepare('a')).id, first.id);
  const second = tasks.start(prepare('b'));
  const third = tasks.start(prepare('c'));
  assert.equal(second.status, 'queued');
  assert.equal(hasActiveStudioTask(db, 'work', 'b'), true);
  control(tasks, second, 'cancel');
  assert.equal(hasActiveStudioTask(db, 'work', 'b'), false);
  await tick();
  assert.equal(prepared.length, 1);
  assert.equal(tasks.list().find((j) => j.id === first.id).percent, 25);
  assert.ok(
    !db
      .prepare('SELECT snapshot_json FROM studio_tasks WHERE id=?')
      .get(first.id)
      .snapshot_json.includes('只在订阅中展示')
  );
  assert.equal(control(tasks, first, 'pause').status, 'stopping');
  await tick();
  assert.equal(prepared.length, 1);
  prepared[0].resolve({ state: 'paused', reason: 'STOP', message: '暂停' });
  await tick();
  assert.equal(prepared[1].input.episodeId, 'c');
  const resumed = control(tasks, first, 'resume');
  assert.equal(resumed.status, 'queued');
  assert.equal(resumed.attempt, 2);
  assert.equal(control(tasks, first, 'cancel').status, 'queued');
  prepared[1].complete();
  await tick();
  assert.equal(prepared[2].input.episodeId, 'a');
  prepared[0].update(4);
  assert.equal(tasks.list().find((j) => j.id === first.id).percent, 25);
  const done = tasks.list().find((j) => j.id === third.id);
  assert.equal(done.flaggedCount, 3);
  const log = readRecentDiagnostics('studio').find((row) => row.meta?.taskId === third.id && row.event === 'done');
  assert.equal(log.meta.completedChunks, 1);
  assert.equal(log.meta.totalChunks, 4);
  assert.equal(log.meta.flaggedCount, 3);
  assert.equal(log.meta.scriptRev, 1);
  assert.ok(!JSON.stringify(log).includes('只在订阅中展示'));
  assert.deepEqual(tasks.clearCompleted(), [third.id]);
  assert.equal(tasks.list().length, 1);
  assert.equal(db.prepare("SELECT script_rev FROM episodes WHERE id='c'").get().script_rev, 1);
});

it('配音和混音同一队列，出队确认已过期报价转需处理，不自动创建新报价', async (t) => {
  const { tasks, submissions, plans, settle } = setup(t);
  const first = tasks.start(produce('d'));
  const next = tasks.start(produce('e', 'remix'));
  assert.equal(next.status, 'queued');
  await tick();
  plans.set(next.id, { ok: false, code: 'QUOTE_EXPIRED', message: '范围变化' });
  assert.deepEqual(submissions, [first.id]);
  settle(first.id, 'succeeded');
  await tick();
  assert.deepEqual(submissions, [first.id, next.id]);
  assert.equal(tasks.list().find((j) => j.id === first.id).status, 'done');
  assert.equal(tasks.list().find((j) => j.id === next.id).reason, 'QUOTE_EXPIRED');
  assert.throws(() => control(tasks, next, 'resume'), /制作范围/);
  assert.deepEqual(tasks.clearCompleted(), [first.id]);
  assert.equal(tasks.list()[0].status, 'failed');
});

it('结果未知时保留原回执并阻止收费任务，重启绝不重交队列中的授权', async (t) => {
  const { tasks, db, submissions, events, restart } = setup(t);
  const first = tasks.start(produce('d'));
  tasks.start(produce('e', 'remix'));
  await tick();
  db.exec("INSERT INTO quotes VALUES ('q','work','d'); INSERT INTO requests VALUES ('q','unknown');");
  const count = events.length;
  const restored = restart();
  assert.equal(events.length, count);
  assert.equal(restored.list().find((j) => j.id === first.id).reason, 'RECEIPT');
  assert.equal(restored.list().find((j) => j.episodeId === 'e').status, 'paused');
  assert.deepEqual(restored.clearCompleted(), []);
  assert.throws(() => control(restored, first, 'resume'), /回执/);
  assert.throws(() => control(restored, first, 'cancel'), /回执/);
  assert.deepEqual(submissions, [first.id]);
  assert.equal(db.prepare('SELECT state FROM requests').get().state, 'unknown');
});

it('历史音效首轮和重试回执、老版本人声与删除保护共用范围，每集仅一行', async (t) => {
  const { tasks, db, submissions } = setup(t);
  db.exec(`INSERT INTO production_runs VALUES ('old','work','d',1,'failed'),('other','another','e',2,'failed');
    INSERT INTO generation_jobs VALUES ('first','unknown',1,'sfx','ws','m','{}','a'),
      ('retry','ready',2,'sfx','another','m','{"requestHash":"a","retryJobId":"first"}','b');
    INSERT INTO production_run_effects VALUES ('old','unknown','first',NULL),('other','received',NULL,NULL);
    INSERT INTO quotes VALUES ('q','work','d');
    INSERT INTO requests VALUES ('q','received'),('q','unknown');`);
  const rows = () =>
    db
      .prepare(UNSETTLED_EPISODES_SQL)
      .all(receiptScope('work'))
      .map((row) => row.episode_id);
  assert.deepEqual(rows(), ['d']);
  assert.equal(hasUnsettledReceipts(db, 'work', 'e'), false);
  assert.equal(hasUnsettledReceipts(db, 'another', 'e'), true);
  db.exec("UPDATE requests SET state='ready'");
  assert.throws(() => assertNoUnsettledReceipts(db, 'work'), /核账/);
  assert.deepEqual(rows(), ['d']);
  const blocked = tasks.start(produce('d'));
  await tick();
  assert.equal(tasks.list()[0].reason, 'RECEIPT');
  assert.deepEqual(submissions, []);
  assert.throws(() => control(tasks, blocked, 'cancel'), /回执/);
  db.exec("UPDATE generation_jobs SET workspace_id='ws' WHERE id='retry'");
  assert.deepEqual(rows(), []);
  assert.doesNotThrow(() => assertNoUnsettledReceipts(db, 'work'));
  control(tasks, blocked, 'cancel');
  assert.equal(tasks.list().length, 0);
  db.exec("UPDATE generation_jobs SET state='sending' WHERE id='first'");
  assert.deepEqual(rows(), ['d']);
});

it('不同环节可并行，导出阶段取自真实状态，暂停后可重做，落盘时不可中断', async (t) => {
  const { tasks, prepared, exports, db } = setup(t);
  tasks.start(prepare('a'));
  const job = tasks.start(output('d'));
  await tick();
  assert.equal(prepared.length, 1);
  assert.deepEqual(job.exportSteps, ['核对目录与混音版本']);
  assert.equal(job.exportTotal, 4);
  control(tasks, job, 'pause');
  await tick();
  assert.equal(tasks.list().find((t) => t.id === job.id).status, 'paused');
  const resumed = control(tasks, job, 'resume');
  assert.equal(exports.length, 2);
  exports[1].commit();
  assert.equal(control(tasks, resumed, 'cancel').locked, true);
  assert.equal(control(tasks, resumed, 'cancel').status, 'running');
  exports[1].complete();
  await tick();
  assert.equal(tasks.list().find((j) => j.id === job.id).exportId, 'output');
  deleteEpisodeTasks(db, 'work', 'd');
  db.exec("UPDATE episodes SET number=5 WHERE id='a'");
  tasks.removeEpisode('work', 'd');
  assert.throws(() => control(tasks, resumed, 'cancel'), /已移除/);
  assert.equal(tasks.list().length, 1);
  assert.match(tasks.list()[0].title, /第 5 集/);
});

it('彻底失败后显式重试更新操作编号，暂停恢复沿用真正的断点，重启不主动派发', async (t) => {
  const { tasks, prepared, stopped, checkpoints, restart } = setup(t);
  const initial = tasks.start(prepare('a'));
  await tick();
  prepared[0].update(1, 'failed');
  checkpoints.set('a', { state: 'failed', operationId: initial.id, attempt: 1 });
  prepared[0].resolve({ state: 'failed', reason: 'INTERNAL', message: '准备失败' });
  await tick();
  const retry = control(tasks, initial, 'resume');
  await tick();
  const current = prepared[1].input.operationId;
  assert.equal(initial.id, retry.id);
  assert.notEqual(current, initial.id);
  control(tasks, retry, 'pause');
  assert.equal(stopped[0], current);
  checkpoints.set('a', { state: 'paused', operationId: current, attempt: 1 });
  prepared[1].resolve({ state: 'paused', reason: 'STOP', message: '暂停' });
  await tick();
  const restored = restart();
  await tick();
  assert.equal(prepared.length, 2);
  assert.equal(restored.list()[0].prepareOperationId, current);
  const continued = control(restored, retry, 'resume');
  await tick();
  assert.equal(prepared[2].input.resumeAttempt, 1);
  assert.equal(prepared[2].input.operationId, current);
  assert.equal(continued.id, initial.id);
  prepared[2].complete();
  await tick();
  assert.equal(restored.list()[0].status, 'done');
});

it('丢失的控制指令、伪造参数、跨集报价不能修改队列，恢复不会重放完成事件', async (t) => {
  const { tasks, prepared, events, restart } = setup(t);
  assert.throws(() => tasks.start(null), /参数无效/);
  assert.throws(() => tasks.start({ ...produce('d'), input: { ...produce('d').input, jobId: 'job-e' } }), /制作报价/);
  const first = tasks.start(prepare('a'));
  await tick();
  prepared[0].complete();
  await tick();
  const count = events.length;
  const restored = restart();
  assert.equal(restored.list()[0].status, 'done');
  assert.equal(control(restored, first, 'cancel').status, 'done');
  assert.equal(events.length, count);
  assert.equal(prepared.length, 1);
});

it('退出时业务已提交，恢复必须核对当前剧本复核记录与混音版本，无完成提醒和重发', async (t) => {
  const { db, tasks, service, prepared, events, submissions, restart } = setup(t);
  const script = tasks.start(prepare('a'));
  const recording = tasks.start(produce('d'));
  await tick();
  db.prepare("INSERT INTO ai_runs VALUES (?,'work','a','prepare','succeeded')").run(script.id);
  db.exec(`UPDATE episodes SET script_rev=1 WHERE id='a';
    INSERT INTO episode_speaker_reviews VALUES ('work','a',1,2);
    INSERT INTO mixes VALUES ('work','d',1,1);`);
  const recordBefore = service.getProductionJob(recording.id);
  service.getProductionJob = () => ({
    ...recordBefore,
    state: 'succeeded',
    currentScriptRev: 1,
    mixRev: 1,
    message: '已完成',
  });
  const before = events.length;
  const restored = restart();
  assert.equal(restored.list().find((j) => j.id === script.id).flaggedCount, 2);
  assert.equal(restored.list().find((j) => j.id === recording.id).mixRev, 1);
  assert.deepEqual(
    restored.list().map((j) => j.status),
    ['done', 'done']
  );
  assert.equal(events.length, before);
  assert.equal(prepared.length, 1);
  assert.equal(submissions.length, 1);
});
