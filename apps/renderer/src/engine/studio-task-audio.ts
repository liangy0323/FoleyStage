import type { StudioTaskSnapshot } from '@foleystage/shared';

/** 独立短音频队列，和作品播放器、录音、导出路径完全分离。 */
const playClip = (src: string): Promise<void> =>
  new Promise((resolve) => {
    const audio = new Audio(src);
    const finish = () => {
      clearTimeout(timer);
      audio.onended = audio.onerror = null;
      audio.pause();
      resolve();
    };
    const timer = setTimeout(finish, 15000);
    audio.onended = audio.onerror = finish;
    void audio.play().catch(finish);
  });

export const createTaskSounds = (play = playClip): ((task: StudioTaskSnapshot) => void) => {
  const played = new Set<string>();
  let queue = Promise.resolve();
  return (task) => {
    if (task.status !== 'done' || task.mode === 'export' || played.has(task.id)) return;
    if (task.mode === 'prepare' ? !task.scriptRev : !task.mixRev) return;
    played.add(task.id);
    const src = task.mode === 'prepare' ? './voice/剧本完成提示音.mp3' : './voice/有声剧制作完成提示音.mp3';
    queue = queue.then(() => play(src)).catch(() => undefined);
  };
};
