import { app, utilityProcess, type BrowserWindow } from 'electron';
import { IPC_CHANNELS } from '@foleystage/shared';
import { AgentService } from '@/agent/runtime';
import { observeWorker } from '@/infrastructure/logging';
import { getDatabase } from '@/infrastructure/database';
import type { SettingsService } from '@/modules/settings';
import { getAgentWorkerPath } from '@/utils';
import { handleRendererRequest } from '../renderer';

/**
 * 绑定到发起请求的工作台顶层文档。刷新、关闭或退出时撤销这份文档的所有执行权限。
 */
export const registerAgentHandlers = (settings: SettingsService): { stopByWork: (workId: string) => void } => {
  const sessions = new Map<BrowserWindow, AgentService>();
  const session = (win: BrowserWindow): AgentService => {
    const existing = sessions.get(win);
    if (existing) return existing;
    const agent = new AgentService(getDatabase(), settings, () =>
      observeWorker(
        utilityProcess.fork(getAgentWorkerPath(), [], {
          serviceName: 'FoleyStage AI',
          stdio: 'ignore',
        })
      )
    );
    const web = win.webContents;
    const dispose = (): void => {
      web.off('did-start-navigation', navigate);
      web.off('render-process-gone', dispose);
      win.off('closed', dispose);
      sessions.delete(win);
      agent.dispose();
    };
    const navigate = (details: Electron.WebContentsDidStartNavigationEventParams): void => {
      if (details.isMainFrame && !details.isSameDocument) dispose();
    };
    web.on('did-start-navigation', navigate);
    web.once('render-process-gone', dispose);
    win.once('closed', dispose);
    sessions.set(win, agent);
    return agent;
  };
  const run = async (win: BrowserWindow, raw: unknown, previous?: number) => {
    const agent = session(win);
    try {
      return await agent.run(
        raw,
        (event) => {
          if (sessions.get(win) === agent && !win.isDestroyed() && !win.webContents.isDestroyed())
            win.webContents.send(IPC_CHANNELS.AGENT_PROGRESS, event);
        },
        previous
      );
    } catch {
      throw new Error('AI 操作参数、版本或当前任务状态不匹配，请重新发起。');
    }
  };
  handleRendererRequest(IPC_CHANNELS.AGENT_START, (win, input: unknown) => run(win, input));
  handleRendererRequest(IPC_CHANNELS.AGENT_PENDING, (win, workId: unknown) => {
    try {
      return session(win).pending(workId);
    } catch {
      throw new Error('无法读取暂停的讨论。');
    }
  });
  handleRendererRequest(IPC_CHANNELS.AGENT_RESUME, (win, input: unknown, attempt: number) =>
    run(win, input, attempt ?? 0)
  );
  handleRendererRequest(IPC_CHANNELS.AGENT_STOP, (win, input: unknown) => sessions.get(win)?.stop(input) ?? false);
  app.on('before-quit', () => {
    for (const agent of sessions.values()) agent.dispose();
  });

  return {
    stopByWork(workId: string): void {
      for (const agent of sessions.values()) {
        agent.stopByWork(workId);
      }
    },
  };
};
