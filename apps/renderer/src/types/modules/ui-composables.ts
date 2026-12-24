import type { ComputedRef, Ref } from 'vue';

import type { AudioPlayerTrack, ConfirmDialogRequest, ToastItem } from './ui';

/**
 * 全局确认对话框的只读状态与操作
 */
export interface ConfirmHost {
  /**
   * 队首等待处理的确认请求
   */
  activeRequest: Readonly<Ref<Readonly<ConfirmDialogRequest> | null>>;

  /**
   * 是否正在等待提交前校验
   */
  isConfirmPending: Readonly<Ref<boolean>>;

  /**
   * 提交失败时展示的可读原因
   */
  confirmError: Readonly<Ref<string>>;

  /**
   * 取消当前请求并推进队列
   */
  handleCancel: () => void;

  /**
   * 执行校验并提交当前确认结果
   */
  handleConfirm: () => Promise<void>;
}

/**
 * 限制鼠标按下和释放位置的点击处理器
 */
export interface SameTargetHandlers {
  /**
   * 按下与抬起目标相同时才执行点击
   */
  onClick: (event: MouseEvent) => void;

  /**
   * 记录按下时的目标节点
   */
  onMousedown: (event: MouseEvent) => void;

  /**
   * 记录释放时的目标节点
   */
  onMouseup: (event: MouseEvent) => void;
}

/**
 * 弹层打开期间的页面滚动控制
 */
export interface ScrollLock {
  /**
   * 锁定外层页面滚动
   */
  lock: () => void;

  /**
   * 释放当前实例持有的滚动锁
   */
  unlock: () => void;
}

/**
 * 全局轻提示队列
 */
export interface ToastHost {
  /**
   * 当前显示的通知队列
   */
  items: Readonly<Ref<readonly Readonly<ToastItem>[]>>;

  /**
   * 按标识关闭对应提示
   */
  dismissToast: (id: number) => void;
}

/**
 * 浮层的层叠顺序管理
 */
export interface ZIndexController {
  /**
   * 分配新的浮层层级
   */
  nextZIndex: () => number;

  /**
   * 读取当前最高层级而不递增
   */
  getCurrentZIndex: () => number;
}

/**
 * 全局音频播放器只读状态与控制接口
 */
export interface AudioPlayerController {
  /**
   * 当前正在承载的音轨信息
   */
  currentTrack: Readonly<Ref<Readonly<AudioPlayerTrack> | null>>;

  /**
   * 当前是否处于播放中
   */
  isPlaying: Readonly<Ref<boolean>>;

  /**
   * 当前播放位置（秒）
   */
  currentTime: Readonly<Ref<number>>;

  /**
   * 当前音轨总时长（秒）
   */
  duration: Readonly<Ref<number>>;

  /**
   * 当前音量（0–1）
   */
  volume: Readonly<Ref<number>>;

  /**
   * 是否静音
   */
  isMuted: Readonly<Ref<boolean>>;

  /**
   * 播放指定音轨或切换同一音轨的暂停/继续；缺少本地真实音频时返回 false
   */
  playTrack: (track: AudioPlayerTrack) => boolean;

  /**
   * 切换当前音轨播放与暂停
   */
  togglePlay: () => void;

  /**
   * 暂停当前播放
   */
  pause: () => void;

  /**
   * 跳转到指定秒数
   */
  seek: (seconds: number) => void;

  /**
   * 设置音量（0–1）
   */
  setVolume: (nextVolume: number) => void;

  /**
   * 切换静音状态
   */
  toggleMute: () => void;

  /**
   * 停止播放、释放音频节点并收起悬浮播放器
   */
  closePlayer: () => void;

  /**
   * 读取当前真实频谱采样数据
   */
  readFrequencyData: (target: Uint8Array<ArrayBuffer>) => boolean;

  /**
   * 判断给定音轨是否为当前承载音轨
   */
  isTrackActive: (id: string) => boolean;

  /**
   * 判断给定音轨是否正在播放
   */
  isTrackPlaying: (id: string) => boolean;
}

/**
 * 本地图片解码与 ObjectURL 生命周期控制器
 */
export interface CoverImageController {
  /**
   * 最新选择的图片是否仍在解码
   */
  isCoverLoading: Ref<boolean>;

  /**
   * 校验图片并移交临时地址，失败或取消时返回空值
   */
  loadCover: (file: File) => Promise<string | undefined>;

  /**
   * 撤销尚未完成的解码并释放其临时地址
   */
  cancelCover: () => void;
}

/**
 * 列表分页与批量选择可选行为配置
 */
export interface LibraryPagesOptions<T> {
  /**
   * 判断条目是否允许参与批量选择（例如内置声音不可选）
   */
  canSelect?: (item: T) => boolean;

  /**
   * 可选异步追加页校验钩子（抛错时保留已有数据与选择并进入可重试状态）
   */
  onBeforeAppend?: (nextOffset: number) => Promise<void>;
}

/**
 * 通用分页与非扩展全选控制器
 */
export interface LibraryPagesController<T> {
  /**
   * 当前已加载的切片行
   */
  rows: ComputedRef<T[]>;

  /**
   * 是否仍有下一页未加载
   */
  hasMore: ComputedRef<boolean>;

  /**
   * 是否正在加载下一页
   */
  isLoadingMore: Ref<boolean>;

  /**
   * 追加下一页失败时的错误提示
   */
  appendError: Ref<string>;

  /**
   * 追加下一页数据（不会自动勾选新追加条目）
   */
  loadMore: () => Promise<void>;

  /**
   * 清除失败状态并重试追加下一页
   */
  retryLoadMore: () => Promise<void>;

  /**
   * 重置回第一页并清空当前勾选集合
   */
  resetPage: () => void;

  /**
   * 当前已勾选的条目 ID 集合
   */
  selectedIds: Ref<Set<string>>;

  /**
   * 当前已加载且已勾选的可选条目数组
   */
  selected: ComputedRef<T[]>;

  /**
   * 当前已加载的可选条目是否已全选
   */
  allSelected: ComputedRef<boolean>;

  /**
   * 全选或取消全选当前已加载的可选条目
   */
  toggleAll: () => void;

  /**
   * 切换单条目的勾选状态
   */
  toggleItem: (item: T) => void;
}
