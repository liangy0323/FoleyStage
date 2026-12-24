/**
 * 为自定义标签页和单选组提供循环方向键导航。只在同组可用按钮之间移动，
 * 通过原生点击复用选择逻辑，Tab 仍由浏览器负责移出组。
 */
export const handleOptionNavigation = (event: KeyboardEvent): void => {
  if (!(event.currentTarget instanceof HTMLElement) || !(event.target instanceof HTMLButtonElement)) return;
  const options = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
  const current = options.indexOf(event.target);
  if (current < 0) return;
  const next = {
    Home: 0,
    End: options.length - 1,
    ArrowDown: current + 1,
    ArrowRight: current + 1,
    ArrowUp: current - 1,
    ArrowLeft: current - 1,
  }[event.key];
  if (typeof next !== 'number') return;
  event.preventDefault();
  const target = options[(next + options.length) % options.length];
  target.focus();
  target.click();
};
