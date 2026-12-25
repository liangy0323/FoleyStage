import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'node:test';

const require = createRequire(import.meta.url);
const {
  initializeDatabase,
  getDatabase,
  closeDatabase,
  transaction,
  DatabaseVersionError,
} = require('../../dist/infrastructure/database/index.js');
const { readStudioCounts } = require('../../dist/modules/assets/studio-counts.js');
const { createLibrary } = require('../../dist/modules/assets/index.js');

/**
 * 每个用例独占本次新建的临时目录，不读取应用的 userData 或用户工作目录。
 */
const workspace = (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'foleystage-s1-'));
  t.after(() => {
    closeDatabase();
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    file: path.join(directory, 'foleystage.sqlite'),
    open: () => {
      initializeDatabase(directory);
      return getDatabase();
    },
  };
};
const saveWork = "INSERT INTO works(id,title,created_at,updated_at) VALUES ('w','测试',1,1)";
const scalar = (db, sql) => Object.values(db.prepare(sql).get())[0];
const settings = (db) => {
  for (const [key, expected] of Object.entries({
    foreign_keys: 1,
    recursive_triggers: 1,
    busy_timeout: 5000,
    journal_mode: 'wal',
    user_version: 3,
    application_id: 0x464f4c59,
    integrity_check: 'ok',
  }))
    assert.equal(scalar(db, 'PRAGMA ' + key), expected, key);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
};

it('空库初始化，重开保留作品、设置和移除结果，不虚构音频', (t) => {
  const { open } = workspace(t);
  assert.throws(getDatabase, /尚未打开/);
  const db = open();
  settings(db);
  for (const [type, count] of Object.entries({ table: 48, view: 4, trigger: 132 })) {
    assert.equal(db.prepare('SELECT count(*) AS n FROM sqlite_schema WHERE type=?').get(type).n, count);
  }
  assert.deepEqual(readStudioCounts(db), { dramaCount: 0, voiceCount: 0, bgmCount: 12, sfxCount: 68 });
  assert.equal(scalar(db, 'SELECT count(*) FROM assets'), 80);
  assert.equal(scalar(db, "SELECT count(*) FROM library_items WHERE source='builtin' AND asset_id IS NULL"), 0);
  db.exec(saveWork);
  db.exec(`
    INSERT INTO voices(id,kind,name,model,remote_id,version,created_at) VALUES ('v','builtin','内置','test','v','1',0);
    UPDATE library_items SET removed_at=1 WHERE id=(SELECT id FROM library_items WHERE kind='sfx' LIMIT 1);
    UPDATE preferences SET export_format='flac';
    ANALYZE;
  `);
  assert.equal(open(), db);
  closeDatabase();
  closeDatabase();
  assert.equal(db.isOpen, false);
  const next = open();
  settings(next);
  assert.equal(scalar(next, 'SELECT export_format FROM preferences'), 'flac');
  assert.equal(scalar(next, "SELECT count(*) FROM characters WHERE role_type='narrator'"), 1);
  assert.deepEqual(readStudioCounts(next), { dramaCount: 1, voiceCount: 0, bgmCount: 12, sfxCount: 67 });
});

it('按备份清单补齐占位素材，保留作者音频和移除标记，内置试听独立于作品目录', async (t) => {
  const { open } = workspace(t);
  const db = open();
  db.exec(`
    DELETE FROM library_items WHERE kind='sfx' AND sort_order>=23;
    UPDATE library_items SET asset_id=NULL,name='旧占位',duration_ms=1;
    UPDATE library_items SET removed_at=123 WHERE id='sfx-004-01';
    DELETE FROM assets;
    INSERT INTO assets VALUES('mine','audio','imports/mine.wav',lower(hex(randomblob(32))));
    INSERT INTO library_items(id,kind,source,name,group_name,keywords,loop,duration_ms,file_name,format,size_label,asset_id)
    VALUES('custom','sfx','local','作者音效','环境','[]',0,1000,'mine.wav','wav','1 KB','mine');
    UPDATE preferences SET work_root='unavailable';
  `);
  closeDatabase();
  const next = open();
  const library = createLibrary(next);
  const items = await library.assets();
  assert.equal(items.find((item) => item.id === 'custom').name, '作者音效');
  assert.equal(scalar(next, "SELECT removed_at FROM library_items WHERE id='sfx-004-01'"), 123);
  await assert.rejects(library.audio('sfx-004-01'), /缺少音频/);
  const builtins = items.filter((item) => item.source === 'builtin');
  assert.equal(builtins.length, 79);
  assert.match(builtins.find((item) => item.id === 'bgm-calm-01').name, /First Sunlight/);
  for (const item of builtins) {
    assert.ok(item.hasAudio && item.wave.length === 28 && item.durationMs > 1);
    assert.equal((await library.audio(item.id)).subarray(0, 4).toString(), 'OggS');
  }
  assert.deepEqual(next.prepare('PRAGMA foreign_key_check').all(), []);
});

it('写入、提交和异步误用出错均回滚，连接可继续使用', (t) => {
  const db = workspace(t).open();
  const save = () => db.exec(saveWork);
  assert.throws(
    () =>
      transaction(db, () => {
        save();
        save();
      }),
    /UNIQUE/
  );
  assert.throws(
    () =>
      transaction(db, () => {
        save();
        db.exec("PRAGMA defer_foreign_keys=ON; UPDATE preferences SET default_chat='missing'");
      }),
    /FOREIGN KEY/
  );
  assert.throws(() => transaction(db, () => transaction(db, save)), /重复开启/);
  assert.throws(() => transaction(db, async () => save()), /同步操作/);
  assert.throws(
    () =>
      transaction(db, () => {
        save();
        return Promise.resolve();
      }),
    /同步操作/
  );
  assert.equal(db.isTransaction, false);
  assert.equal(scalar(db, 'SELECT count(*) FROM works'), 0);
  assert.equal(scalar(db, 'SELECT count(*) FROM characters'), 0);
  assert.equal(
    transaction(db, () => {
      save();
      return readStudioCounts(db).dramaCount;
    }),
    1
  );
});

it('拒绝陌生库、未来版本、缺失授权防护的库或损坏文件，失败后释放连接', (t) => {
  const { file, open } = workspace(t);
  const foreign = new DatabaseSync(file);
  foreign.exec("CREATE TABLE legacy(id TEXT); INSERT INTO legacy VALUES ('user-data')");
  foreign.close();
  const original = readFileSync(file);
  assert.throws(open, DatabaseVersionError);
  assert.deepEqual(readFileSync(file), original);
  assert.throws(getDatabase, /尚未打开/);
  writeFileSync(file, 'damaged'.repeat(100));
  assert.throws(open, /not a database/);
  assert.equal(readFileSync(file, 'utf8'), 'damaged'.repeat(100));
  writeFileSync(file, '');
  open().exec('PRAGMA user_version=99');
  closeDatabase();
  assert.throws(open, DatabaseVersionError);
  const future = new DatabaseSync(file);
  assert.equal(scalar(future, 'PRAGMA user_version'), 99);
  future.exec('PRAGMA user_version=1; DROP TRIGGER guard_send');
  future.close();
  assert.throws(open, DatabaseVersionError);
});

it('中断只暂停 AI 任务，保留断点，将仍在发送的音频请求记为待核账', (t) => {
  const { open } = workspace(t);
  const db = open();
  db.exec(saveWork);
  db.exec(`
    INSERT INTO episodes(work_id,id,number,title,updated_at) VALUES ('w','e',1,'开篇',1);
    INSERT INTO ai_runs(id,work_id,episode_id,kind,input_hash,base_json,created_at,updated_at)
      VALUES ('r','w','e','prepare','h','{"schemaVersion":1}',1,1);
    INSERT INTO ai_steps(run_id,step_no,attempt,phase,chunk_key,kind,started_at,finished_at,state,checkpoint_json)
      VALUES ('r',1,1,'plan','a','checkpoint',1,2,'succeeded','{"schemaVersion":1}');
    INSERT INTO ai_steps(run_id,step_no,attempt,phase,chunk_key,kind,started_at,provider,model)
      VALUES ('r',2,1,'plan','b','model',3,'local','demo');
    UPDATE preferences SET workspace_id='test',speech_secret_ref='demo';
    INSERT INTO generation_jobs(id,kind,workspace_id,model,input_hash,manifest_json,created_at,expires_at)
      SELECT value,'design','test','mock',value,'{"schemaVersion":1}',0,unixepoch()*1000+60000
      FROM json_each('["a","b","c","d"]');
    UPDATE generation_jobs SET approved_at=1,state='sending' WHERE id<>'d';
    UPDATE generation_jobs SET state='received',provider_request_id='receipt-'||id WHERE id IN ('b','c');
    UPDATE generation_jobs SET state='ready',remote_id='saved' WHERE id='c';
    INSERT INTO voices(id,kind,name,model,remote_id,version,workspace_id,job_id,original_prompt,preview_text,created_at)
      VALUES ('saved','designed','设计','mock','saved','1','test','c','清澈','123456789012345',4);
  `);
  assert.equal(scalar(open(), 'SELECT state FROM ai_runs'), 'running');
  closeDatabase();
  const next = open();
  assert.equal(scalar(next, 'SELECT state FROM ai_runs'), 'paused');
  assert.equal(scalar(next, 'SELECT state FROM ai_steps WHERE step_no=1'), 'succeeded');
  assert.equal(scalar(next, 'SELECT state FROM ai_steps WHERE step_no=2'), 'interrupted');
  assert.equal(scalar(next, "SELECT state FROM billing_records WHERE local_id='a'"), 'unknown');
  assert.equal(scalar(next, "SELECT provider_request_id FROM generation_jobs WHERE id='b'"), 'receipt-b');
  assert.deepEqual(
    next
      .prepare('SELECT state FROM generation_jobs ORDER BY id')
      .all()
      .map((row) => row.state),
    ['unknown', 'received', 'ready', 'planned']
  );
  assert.throws(() => next.exec("UPDATE generation_jobs SET state='sending' WHERE id='a'"), /状态/);
  assert.equal(readStudioCounts(next).voiceCount, 1);
  next.exec("UPDATE voices SET archived_at=5 WHERE id='saved'");
  assert.equal(readStudioCounts(next).voiceCount, 0);
  settings(next);
});
