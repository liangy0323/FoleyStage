import { START_LOCATION, type Router } from 'vue-router';

const key = 'foleystage:episode-route';

/** 同窗口刷新后重新订阅已有制作任务。用户主动离开导演台时，立即忘记本集。 */
export const installRecordingRoute = (
  router: Router,
  lookup: (workId: string, episodeId: string) => Promise<{ workId: string; episodeId: string } | null>,
  getStorage: () => Pick<Storage, 'setItem' | 'getItem' | 'removeItem'> = () => window.sessionStorage
): (() => void) => {
  const before = router.beforeEach(async (to, from) => {
    if (from !== START_LOCATION || to.name !== 'home') return;
    try {
      const path = getStorage().getItem(key);
      if (!path) return;
      const target = router.resolve(path);
      if (target.name !== 'episode') return;
      const workId = String(target.params.dramaId);
      const episodeId = String(target.params.episodeId);
      const job = await lookup(workId, episodeId);
      if (job?.workId === workId && job.episodeId === episodeId) {
        return {
          name: 'episode',
          params: { dramaId: workId, episodeId },
          replace: true,
        };
      }
    } catch {
      // 恢复失败时允许正常启动。这里不重发、不续录，也不改变后台任务。
    }
  });
  const remember = () => {
    const page = router.currentRoute.value;
    if (page === START_LOCATION) return;
    try {
      const storage = getStorage();
      if (page.name === 'episode') storage.setItem(key, page.path);
      else storage.removeItem(key);
    } catch {
      // 存储不可用不影响手动导航。
    }
  };
  remember();
  const after = router.afterEach(remember);
  return () => {
    before();
    after();
  };
};
