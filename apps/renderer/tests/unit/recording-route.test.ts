import { expect, it } from '@rstest/core';
import { createMemoryHistory, createRouter } from 'vue-router';
import { installRecordingRoute } from '@/router/recording-route';

const session = () => {
  const entries = new Map<string, string>();
  const storage = {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => {
      entries.set(key, value);
    },
    removeItem: (key: string) => {
      entries.delete(key);
    },
  };
  return (lookup: Parameters<typeof installRecordingRoute>[1]) => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        {
          name: 'episode',
          path: '/drama/:dramaId/episode/:episodeId',
          component: {},
        },
        { name: 'home', path: '/', component: {} },
      ],
    });
    installRecordingRoute(router, lookup, () => storage);
    return router;
  };
};

it('整集制作期间重载三次都接回原集，主动离开后不抢回导航', async () => {
  const open = session();
  const reads: string[] = [];
  const lookup = async (workId: string, episodeId: string) => {
    reads.push(workId + '/' + episodeId);
    return { workId, episodeId };
  };
  let router = open(lookup);
  const path = '/drama/w/episode/e';
  await router.push(path + '?temporary=1');
  for (let i = 0; i < 3; i++) {
    router = open(lookup);
    await router.push('/');
    expect(router.currentRoute.value.fullPath).toBe(path);
  }
  await router.push('/');
  router = open(lookup);
  await router.push('/');
  expect(router.currentRoute.value.name).toBe('home');
  expect(reads).toEqual(['w/e', 'w/e', 'w/e']);
});

it('无任务、任务不匹配或读取失败时不打开旧导演台', async () => {
  for (const lookup of [
    async () => null,
    async () => ({ workId: 'w', episodeId: 'other' }),
    async () => {
      throw new Error('不可用');
    },
  ]) {
    const open = session();
    await open(lookup).push('/drama/w/episode/e');
    const next = open(lookup);
    await next.push('/');
    expect(next.currentRoute.value.name).toBe('home');
  }
});
