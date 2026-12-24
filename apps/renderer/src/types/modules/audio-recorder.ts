/**
 * 丝绸多层波带声纹的运行态：
 * idle 待机轻呼吸，recording 实时跟随人声，simulating 演示模拟人声起伏，silent 静音收平，ready 录制完成缓流
 */
export type SilkWaveMode = 'idle' | 'recording' | 'simulating' | 'silent' | 'ready';

/**
 * 解析后的三通道 RGB 颜色值
 */
export interface RgbColor {
  /**
   * 红色通道（0–255）
   */
  r: number;

  /**
   * 绿色通道（0–255）
   */
  g: number;

  /**
   * 蓝色通道（0–255）
   */
  b: number;
}

/**
 * 单层丝绸声纹波带的几何与配色参数
 */
export interface RibbonLayer {
  /**
   * 主谐波频率系数
   */
  freq1: number;

  /**
   * 次谐波频率系数
   */
  freq2: number;

  /**
   * 主谐波流动速率
   */
  speed1: number;

  /**
   * 次谐波流动速率
   */
  speed2: number;

  /**
   * 主谐波初始相位
   */
  phase1: number;

  /**
   * 次谐波初始相位
   */
  phase2: number;

  /**
   * 振幅缩放比例
   */
  ampScale: number;

  /**
   * 波带厚度系数
   */
  thicknessScale: number;

  /**
   * 绑定的低/中/高频段索引
   */
  bandIndex: 0 | 1 | 2;

  /**
   * 填充透明度基准
   */
  fillAlpha: number;

  /**
   * 高光脊线透明度基准
   */
  ridgeAlpha: number;

  /**
   * 调色板循环偏移
   */
  paletteShift: number;
}

/**
 * 可选麦克风输入设备描述
 */
export interface AudioInputDeviceOption {
  /**
   * 浏览器分配的音频输入设备标识
   */
  deviceId: string;

  /**
   * 面向用户的设备名称
   */
  label: string;
}

/**
 * 录音启动阶段的可区分异常分类
 */
export type VoiceRecorderErrorCode = 'unsupported' | 'no-device' | 'permission-denied' | 'failed';

/**
 * 录音停止后产出的标准 16-bit 单声道 WAV 资产
 */
export interface VoiceRecordingResult {
  /**
   * 标准 audio/wav 二进制对象，可直接生成 ObjectURL 试听
   */
  wavBlob: Blob;

  /**
   * 原始 WAV 字节缓冲
   */
  wavBuffer: ArrayBuffer;

  /**
   * 实测有效音频时长（秒）
   */
  durationSec: number;

  /**
   * 输出采样率（Hz）
   */
  sampleRate: number;
}

/**
 * 启动麦克风录音时的参数与实时回调
 */
export interface VoiceRecorderStartOptions {
  /**
   * 指定麦克风设备标识，缺省时使用系统默认输入设备
   */
  deviceId?: string;

  /**
   * 输出目标采样率，默认 44100 Hz
   */
  targetSampleRate?: number;

  /**
   * 每帧回传平滑能量与低/中/高频段数据，供丝绸声纹引擎直接消费
   */
  onLevel?: (rms: number, bands: [number, number, number]) => void;

  /**
   * 连续静音状态变化通知（持续 3 秒低于阈值触发 true）
   */
  onSilenceChange?: (isSilent: boolean) => void;
}

/**
 * 录音完成后回传给新建音色向导的标准 WAV 资产结构
 */
export interface RecordedAudioPayload {
  /**
   * 生成的 WAV 文件名
   */
  name: string;

  /**
   * WAV 文件体积（字节）
   */
  sizeBytes: number;

  /**
   * 音频有效时长（秒）
   */
  durationSec: number;

  /**
   * 可供全局播放器直接回放的 ObjectURL
   */
  objectUrl: string;

  /**
   * 采样率（Hz）
   */
  sampleRate: number;

  /**
   * 是否为演示模拟录制产物
   */
  isSimulated: boolean;
}

/**
 * 新建音色克隆向导当前选中的参考干声资产
 */
export interface SelectedAudioFile {
  /**
   * 音频文件名
   */
  name: string;

  /**
   * 文件字节数
   */
  sizeBytes: number;

  /**
   * 音频有效时长（秒）
   */
  durationSec: number;

  /**
   * 供试听的本地 ObjectURL
   */
  objectUrl?: string;

  /**
   * 音频采集来源：upload 上传，record 录音，sample 示例
   */
  origin: 'upload' | 'record' | 'sample';

  /**
   * 是否为演示模拟录制产物
   */
  isSimulated?: boolean;
}
