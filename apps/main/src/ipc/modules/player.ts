import { BrowserWindow, ipcMain, screen } from 'electron';
import { IPC_CHANNELS, type PlayerTrack } from '@foleystage/shared';
import { logDiagnostic } from '@/infrastructure/logging';
import { getDatabase } from '@/infrastructure/database';
import type { EpisodesMainService, MixPlanDocument } from '@/types';
import { DEV_RENDERER_URL, getPreloadPath, getProdRendererIndexPath, isDev, isTrustedRendererUrl } from '@/utils';
import { handleRendererRequest } from '../renderer';

/** 仅允许主窗口指定起始集，播放器无法自行查询其他作品或使用工作台 IPC。 */
export function registerPlayer(service: EpisodesMainService): (workId: string, episodeId?: string) => void {
  let player: BrowserWindow | null = null;
  let selected: { workId: string; episodeId: string; playable: Map<number, string> } | null = null;
  handleRendererRequest(IPC_CHANNELS.PLAYER_OPEN, async (owner, workId: string, episodeId: string) => {
    const detail = await service.get(workId, episodeId);
    if (detail?.episode.status !== 'ready' || !detail.episode.mixRev) throw new Error('当前剧集尚无成片。');
    player?.destroy();
    const height = Math.min(796, screen.getDisplayMatching(owner.getBounds()).workArea.height - 24);
    const win = new BrowserWindow({
      width: 396,
      height,
      minWidth: 328,
      minHeight: 480,
      frame: false,
      title: '幕声 · 听成片',
      backgroundColor: '#19262b',
      show: false,
      maximizable: false,
      webPreferences: {
        preload: getPreloadPath(),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        additionalArguments: ['--foley-player'],
      },
    });
    selected = { workId, episodeId, playable: new Map() };
    player = win;
    const close = () => {
      if (!win.isDestroyed()) win.destroy();
    };
    owner.once('closed', close);
    win.once('closed', () => {
      owner.off('closed', close);
      if (player === win) {
        player = null;
        selected = null;
      }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (e) => e.preventDefault());
    try {
      if (isDev()) await win.loadURL(DEV_RENDERER_URL);
      else await win.loadFile(getProdRendererIndexPath());
      if (!win.isDestroyed()) win.show();
    } catch {
      close();
      throw new Error('播放器加载失败。');
    }
  });
  ipcMain.handle(
    IPC_CHANNELS.PLAYER_ACTION,
    async (event, action: unknown, index?: unknown): Promise<PlayerTrack | void> => {
      const session = selected;
      if (
        !player ||
        !session ||
        event.sender !== player.webContents ||
        event.senderFrame !== player.webContents.mainFrame ||
        !isTrustedRendererUrl(event.senderFrame.url)
      )
        throw new Error('无效播放器。');
      if (action === 'close') return player.close();
      if (action === 'minimize') return player.minimize();
      const { workId } = session;
      if (action !== 'load' || (index !== undefined && typeof index !== 'number')) throw new Error('无效播放操作。');
      const episodeId = index === undefined ? session.episodeId : session.playable.get(index);
      if (!episodeId) throw new Error('该集暂无成片。');
      const detail = await service.get(workId, episodeId);
      if (detail?.episode.status !== 'ready' || !detail.episode.mixRev) throw new Error('成片已更新。');
      const { episode, work } = detail;
      const mixRev = detail.episode.mixRev;
      const row = getDatabase()
        .prepare('SELECT render_plan_json FROM mixes WHERE work_id=? AND episode_id=? AND rev=? AND script_rev=?')
        .get(workId, episodeId, mixRev, episode.scriptRev);
      if (!row) throw new Error('成片与剧本版本不一致。');
      const plan = JSON.parse(String(row.render_plan_json)) as MixPlanDocument;
      const starts = new Map(plan.speech.map((s) => [s.requestId, s.startMs]));
      const lines = new Map(detail.lines.map((l) => [l.id, l.body]));
      const start = Date.now();
      const audio = await service.readMixAudio({ workId, episodeId, mixRev }).catch((error: unknown) => {
        logDiagnostic('player', 'audio-failed', {
          durationMs: Date.now() - start,
          meta: { workId, episodeId, mixRev, ok: false },
        });
        throw error;
      });
      logDiagnostic('player', 'audio-loaded', {
        durationMs: Date.now() - start,
        meta: { workId, episodeId, mixRev, bytes: audio.byteLength },
      });
      if (selected !== session) throw new Error('已切换成片。');
      const playable = new Map<number, string>();
      const episodes = work.episodes
        .map((item) => {
          const ready = item.status === 'ready' && !!item.mixRev;
          if (ready) playable.set(item.index, item.id);
          return { index: item.index, playable: ready };
        })
        .sort((a, b) => a.index - b.index);
      selected = { workId, episodeId, playable };
      return {
        workId,
        title: work.title,
        episode: '第 ' + episode.index + ' 集 · ' + episode.title,
        cover: work.coverUrl,
        episodeIndex: episode.index,
        episodes,
        audio,
        lines: plan.marks
          .map((m) => ({ text: lines.get(m.lineId) ?? '', startMs: (starts.get(m.requestId) ?? 0) + m.startMs }))
          .filter((l) => l.text)
          .sort((a, b) => a.startMs - b.startMs),
      };
    }
  );
  // 删除当前集才关窗。其他集只刷新可播列表和集号，保留播放位置。
  return (workId, episodeId) => {
    const session = selected;
    if (!session || !player || session.workId !== workId) return;
    if (!episodeId || episodeId === session.episodeId) {
      player.destroy();
      return;
    }
    void service
      .get(workId, session.episodeId)
      .then((detail) => {
        if (!detail || !player || player.isDestroyed() || selected !== session) return;
        const { episode, work } = detail;
        const playable = new Map<number, string>();
        const episodes = work.episodes
          .map((item) => {
            const ready = item.status === 'ready' && !!item.mixRev;
            if (ready) playable.set(item.index, item.id);
            return { index: item.index, playable: ready };
          })
          .sort((a, b) => a.index - b.index);
        session.playable = playable;
        player.webContents.send(IPC_CHANNELS.PLAYER_LIST_CHANGED, {
          episodeIndex: episode.index,
          episode: '第 ' + episode.index + ' 集 · ' + episode.title,
          episodes,
        });
      })
      .catch(() => logDiagnostic('player', 'refresh-failed', { meta: { workId, episodeId } }));
  };
}
