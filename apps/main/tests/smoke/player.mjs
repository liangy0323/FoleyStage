/** 隔离 Electron 播放器，使用静音样本验证逐句跟随、进度拖动、暂停、下一集和受限桥。 */
import { createRequire } from 'node:module';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const require = createRequire(import.meta.url);
if (!process.versions.electron) {
  const root = mkdtempSync(path.join(tmpdir(), 'foley-player-'));
  try {
    const env = { ...process.env, FOLEY_PLAYER_ROOT: root };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [fileURLToPath(import.meta.url)], {
      env,
      timeout: 50000,
      stdio: 'inherit',
      windowsHide: true,
    });
    assert.equal(result.status, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
} else {
  const { app, BrowserWindow } = require('electron');
  app.setPath('userData', process.env.FOLEY_PLAYER_ROOT);
  app.commandLine.appendSwitch('mute-audio');
  app.disableHardwareAcceleration();
  const dist = fileURLToPath(new URL('../../../renderer/dist/', import.meta.url));
  const server = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://localhost').pathname;
    const file = path.resolve(dist, pathname === '/' ? 'index.html' : pathname.slice(1));
    if (!file.startsWith(dist)) return res.writeHead(404).end();
    try {
      res.setHeader(
        'Content-Type',
        { '.js': 'text/javascript', '.html': 'text/html; charset=utf-8', '.css': 'text/css' }[path.extname(file)] ??
          'application/octet-stream'
      );
      res.end(readFileSync(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  app
    .whenReady()
    .then(async () => {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      process.env.RENDERER_DEV_PORT = String(server.address().port);
      const renderer = require('../../dist/ipc/renderer.js');
      const database = require('../../dist/infrastructure/database/index.js');
      const { allocateStereoWav } = require('../../dist/modules/production/mixer.js');
      const { registerPlayer } = require('../../dist/ipc/modules/player.js');
      const owner = new BrowserWindow({ show: false });
      let open;
      renderer.handleRendererRequest = (_, fn) => {
        open = fn;
      };
      database.getDatabase = () => ({
        prepare: () => ({
          get: () => ({
            render_plan_json: JSON.stringify({
              speech: [{ requestId: 'one', startMs: 0 }],
              marks: [
                { requestId: 'one', lineId: 'a', startMs: 0 },
                { requestId: 'one', lineId: 'b', startMs: 1500 },
              ],
            }),
          }),
        }),
      });
      const episodes = [
        { index: 1, id: 'first', status: 'ready', mixRev: 1 },
        { index: 2, id: 'draft', status: 'draft' },
        { index: 44, id: 'last', status: 'ready', mixRev: 1 },
        { index: 3, id: 'third', status: 'ready', mixRev: 1 },
        ...Array.from({ length: 40 }, (_, i) => ({ index: i + 4, id: 'draft-' + i, status: 'draft' })),
      ];
      registerPlayer({
        get: async (_, id) => ({
          work: { title: '作品', episodes },
          episode: { ...episodes.find((e) => e.id === id), title: id },
          lines: [
            { id: 'a', body: '第一句' },
            { id: 'b', body: '第二句' },
          ],
        }),
        readMixAudio: async ({ episodeId }) => allocateStereoWav(48000 * 4 * (episodeId === 'last' ? 8 : 6)),
      });
      await assert.rejects(open(owner, 'w', 'draft'));
      await open(owner, 'w', 'first');
      const player = BrowserWindow.getAllWindows().find((w) => w !== owner);
      const run = (code) => player.webContents.executeJavaScript(code, true);
      const wait = async (code) => {
        for (let i = 0; i < 100; i++) {
          if (await run(code)) return;
          await new Promise((resolve) => setTimeout(resolve, 80));
        }
        throw new Error(code + ' ' + (await run('document.body.innerText.slice(0,150)')));
      };
      await wait('document.querySelector("audio")?.currentTime>0');
      assert.equal(await run('typeof window.electronAPI'), 'undefined');
      await wait('document.querySelector(".listener__title img")?.naturalWidth>0');
      assert.ok(await run('document.querySelector(".listener__wave canvas")!==null'));
      assert.ok(await run('document.querySelector("[aria-label=上一集]").disabled'));
      assert.ok(await run('window.foleyPlayer.load(2).then(()=>false,()=>true)'));
      assert.ok(await run('window.foleyPlayer.load(999).then(()=>false,()=>true)'));
      await run('document.querySelector("[aria-label=暂停]").click()');
      await wait('document.querySelector(".listener__times span:last-child")?.textContent==="00:06"');
      const bar = await run('document.querySelector("[aria-label=播放进度]").getBoundingClientRect().toJSON()');
      const mouse = (type, ratio) =>
        player.webContents.sendInputEvent({
          type,
          x: Math.round(bar.x + bar.width * ratio),
          y: Math.round(bar.y + bar.height / 2),
          button: 'left',
          clickCount: 1,
          modifiers: type === 'mouseMove' ? ['leftButtonDown'] : [],
        });
      mouse('mouseDown', 0.5);
      mouse('mouseUp', 0.5);
      await wait('document.querySelector(".is-active")?.textContent==="第二句"');
      await wait('document.querySelector(".listener__times span").textContent==="00:03"');
      const openQueue = async () => {
        await run('document.querySelector("button[aria-label=选集]").click()');
        await wait('document.querySelector("dialog").open');
      };
      await openQueue();
      assert.deepEqual(
        await run('Array.from(document.querySelectorAll(".episode-sheet__item"),b=>b.textContent.trim()).slice(0,4)'),
        ['第 1 集', '第 2 集', '第 3 集', '第 4 集']
      );
      assert.ok(await run('document.querySelectorAll(".episode-sheet__item")[1].disabled'));
      await run('document.querySelector(".episode-sheet__item[aria-current=true]").click()');
      assert.ok(await run('!document.querySelector("dialog").open && document.querySelector("audio").currentTime===3'));
      mouse('mouseDown', 0.5);
      mouse('mouseMove', 0.1);
      mouse('mouseUp', 0.1);
      await wait(
        'document.querySelector("audio").currentTime<1 && document.querySelector(".is-active")?.textContent==="第一句"'
      );
      assert.ok(await run('document.querySelector("audio").paused'));
      await run('document.querySelectorAll(".listener__line")[1].click()');
      await wait('document.querySelector(".listener__line[aria-current=true]")?.textContent==="第二句"');
      assert.equal(await run('document.querySelector("audio").currentTime'), 1.5);
      assert.equal(await run('document.querySelector(".listener__seek").valueAsNumber'), 1.5);
      assert.ok(await run('document.querySelector("audio").paused'));
      await run('document.querySelector("[aria-label=播放]").click()');
      await wait('!document.querySelector("audio").paused');
      await run('document.querySelector(".listener__line").click()');
      await wait(
        'document.querySelector(".is-active")?.textContent==="第一句" && document.querySelector("audio").currentTime<1'
      );
      assert.ok(await run('!document.querySelector("audio").paused'));
      await wait('document.querySelector(".is-active")?.textContent==="第二句"');
      await run('document.querySelector("[aria-label=下一集]").click()');
      await wait('document.body.innerText.includes("third")&&!document.querySelector("[aria-label=上一集]").disabled');
      await run('document.querySelector("[aria-label=上一集]").click()');
      await wait('document.body.innerText.includes("first")&&!document.querySelector("[aria-label=下一集]").disabled');
      await openQueue();
      await run('document.querySelector(".episode-sheet__item:last-child").click()');
      await wait('document.body.innerText.includes("last")&&document.querySelector("[aria-label=下一集]").disabled');
      assert.ok(
        await run(
          '!document.querySelector("dialog").open && document.querySelector(".episode-sheet__item:last-child").ariaCurrent==="true"'
        )
      );
      await wait('document.querySelector(".listener__seek").getAttribute("aria-valuetext")==="00:00 / 00:08"');
      await openQueue();
      assert.equal(await run('document.querySelectorAll(".episode-sheet__item").length'), 44);
      await wait(`(() => {
        const list = document.querySelector('.episode-sheet__list');
        const active = list.querySelector('[aria-current=true]');
        return list.scrollTop > 0 && active.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 1;
      })()`);
      player.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      player.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await wait('!document.querySelector("dialog").open');
      await run('document.querySelector("[aria-label=关闭]").click()');
      console.log('播放器隔离烟测通过');
      server.close();
      app.exit(0);
    })
    .catch((e) => {
      console.error(e);
      app.exit(1);
    });
}
