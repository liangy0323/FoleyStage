import type { LibraryItem } from '@foleystage/shared';
import { desktopBridge } from './desktop';
import { makeSfxPreview } from '@/engine/sfx-preview';
import type {
  AssetLibraryItem,
  AssetLibraryService,
  AssetLibraryTab,
  BgmAssetItem,
  BgmMood,
  ImportBgmInput,
  ImportSfxInput,
  LucideIconName,
  SfxAssetItem,
  SfxCategory,
  SfxPreviewPresetKind,
} from '@/types';

/**
 * 标准化 11 大类音效分类（与 schema.sql 基础包完全对齐）
 */
export const SFX_CATEGORIES: readonly SfxCategory[] = [
  '环境',
  '天气',
  '动物',
  '脚步',
  '门窗',
  '日常',
  '打斗',
  '人物',
  '转场',
  '交通',
  '衣料',
];

/**
 * 标准化 12 类背景音乐情绪分类
 */
export const BGM_MOODS: readonly BgmMood[] = [
  '平静',
  '欢快',
  '抒情',
  '治愈',
  '紧张',
  '悬疑',
  '悲伤',
  '悲壮',
  '宏伟',
  '励志',
  '动感',
  '幽默',
];

const CATEGORY_ICON_MAP: Record<SfxCategory, LucideIconName> = {
  环境: 'Flame',
  天气: 'CloudRain',
  动物: 'Feather',
  脚步: 'Footprints',
  门窗: 'DoorOpen',
  日常: 'Bell',
  打斗: 'Swords',
  人物: 'AudioLines',
  转场: 'Zap',
  交通: 'Compass',
  衣料: 'AudioWaveform',
};

/**
 * 根据种子生成确定性波形预览条（28 根，12–98）
 */
export const buildAssetWave = (seed: string, loop = false, bars = 28): number[] => {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const result: number[] = [];
  for (let i = 0; i < bars; i += 1) {
    hash ^= i * 37 + 13;
    hash = Math.imul(hash, 16777619);
    const ratio = ((hash >>> 0) % 1000) / 1000;
    const envelope = loop
      ? 0.52 + 0.48 * Math.sin((i / bars) * Math.PI * 2 + 0.6)
      : Math.sin(((i + 0.5) / bars) * Math.PI);
    const val = Math.round(Math.max(12, Math.min(98, (22 + ratio * 76) * (0.45 + 0.55 * Math.abs(envelope)))));
    result.push(val);
  }
  return result;
};

/**
 * 推断演示音效合成所使用的声学模板，使离线演示样音可本地真实播放
 */
export const inferSfxPreviewKind = (text: string): SfxPreviewPresetKind => {
  if (/雨|细雨|密雨|下雨|水|茶/.test(text)) return 'rain';
  if (/火|篝火|燃烧|柴/.test(text)) return 'campfire';
  if (/雷|闷雷|炸雷|转场|重击/.test(text)) return 'thunder';
  if (/刀|剑|兵器|打斗/.test(text)) return 'sword';
  if (/心跳|心脏/.test(text)) return 'heartbeat';
  if (/脚步|行走|快步|鞋|走廊|马蹄/.test(text)) return 'steps';
  if (/门|敲门|摔门|开关|车门/.test(text)) return 'door';
  if (/书|纸|衣|布/.test(text)) return 'paper';
  return 'generic';
};

/**
 * 构造基础包内置音效清单（23 条，与 schema.sql 初始目录对齐）
 */
export const createBuiltinSfxItems = (): SfxAssetItem[] => [
  {
    id: 'sfx-004-01',
    name: '篝火 · 燃烧噼啪',
    category: '环境',
    object: '篝火',
    action: '燃烧噼啪',
    keywords: ['火堆爆裂', '柴火', '火炉', '火堆', '燃烧'],
    enKeyword: 'campfire crackling loop',
    loop: true,
    durationSec: 14.0,
    channels: 1,
    icon: 'Flame',
    source: 'builtin',
    fileName: '环境_篝火_燃烧噼啪_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '168 KB',
    playable: true,
    wave: buildAssetWave('sfx-004-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-038-01',
    name: '屋内 · 窗外密雨',
    category: '环境',
    object: '屋内',
    action: '窗外密雨',
    keywords: ['雨声骤大', '下雨', '屋檐', '大雨', '室内雨声'],
    enKeyword: 'heavy rain window indoor loop',
    loop: true,
    durationSec: 12.0,
    channels: 2,
    icon: 'CloudRain',
    source: 'builtin',
    fileName: '环境_屋内_窗外密雨_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '178 KB',
    playable: true,
    wave: buildAssetWave('sfx-038-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-065-01',
    name: '街道 · 城市车流',
    category: '环境',
    object: '街道',
    action: '城市车流',
    keywords: ['马路', '都市', '车流', '街道', '户外'],
    enKeyword: 'city street traffic ambience loop',
    loop: true,
    durationSec: 15.0,
    channels: 2,
    icon: 'Compass',
    source: 'builtin',
    fileName: '环境_街道_城市车流_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '193 KB',
    playable: true,
    wave: buildAssetWave('sfx-065-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-027-01',
    name: '市集 · 古街人声',
    category: '环境',
    object: '市集',
    action: '古街人声',
    keywords: ['古风', '市井', '集市', '客栈', '人群'],
    enKeyword: 'medieval market crowd ambience',
    loop: true,
    durationSec: 15.0,
    channels: 1,
    icon: 'Users',
    source: 'builtin',
    fileName: '环境_市集_古街人声_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '164 KB',
    playable: true,
    wave: buildAssetWave('sfx-027-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-068-01',
    name: '雷声 · 远处闷雷',
    category: '天气',
    object: '雷声',
    action: '远处闷雷',
    keywords: ['雷声', '闷雷', '打雷', '滚雷', '阴雨'],
    enKeyword: 'distant thunder rumble',
    loop: false,
    durationSec: 8.0,
    channels: 2,
    icon: 'CloudLightning',
    source: 'builtin',
    fileName: '天气_雷声_远处闷雷_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '64 KB',
    playable: true,
    wave: buildAssetWave('sfx-068-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-025-01',
    name: '雷声 · 近处炸雷',
    category: '天气',
    object: '雷声',
    action: '近处炸雷',
    keywords: ['霹雳', '炸雷', '雷鸣', '电闪'],
    enKeyword: 'close thunder clap crack',
    loop: false,
    durationSec: 6.9,
    channels: 1,
    icon: 'CloudLightning',
    source: 'builtin',
    fileName: '天气_雷声_近处炸雷_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '60 KB',
    playable: true,
    wave: buildAssetWave('sfx-025-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-069-01',
    name: '雨声 · 小雨循环',
    category: '天气',
    object: '雨声',
    action: '小雨循环',
    keywords: ['细雨', '小雨', '绵绵', '雨夜'],
    enKeyword: 'gentle light rain loop',
    loop: true,
    durationSec: 15.0,
    channels: 2,
    icon: 'CloudRain',
    source: 'builtin',
    fileName: '天气_雨声_小雨循环_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '225 KB',
    playable: true,
    wave: buildAssetWave('sfx-069-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-064-01',
    name: '猫头鹰 · 深夜鸣叫',
    category: '动物',
    object: '猫头鹰',
    action: '深夜鸣叫',
    keywords: ['夜鸟', '猫头鹰', '树林', '荒野'],
    enKeyword: 'tawny owl hoot night',
    loop: false,
    durationSec: 3.0,
    channels: 2,
    icon: 'Feather',
    source: 'builtin',
    fileName: '动物_猫头鹰_深夜鸣叫_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '27 KB',
    playable: true,
    wave: buildAssetWave('sfx-064-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-059-01',
    name: '马蹄 · 单骑疾驰',
    category: '动物',
    object: '马蹄',
    action: '单骑疾驰',
    keywords: ['奔马', '马匹', '骑行', '官道'],
    enKeyword: 'horse galloping hooves',
    loop: false,
    durationSec: 10.3,
    channels: 1,
    icon: 'Feather',
    source: 'builtin',
    fileName: '动物_马蹄_单骑疾驰_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '108 KB',
    playable: true,
    wave: buildAssetWave('sfx-059-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-066-01',
    name: '石板路 · 布鞋行走',
    category: '脚步',
    object: '石板路',
    action: '布鞋行走',
    keywords: ['脚步', '走路', '布鞋', '青石板', '石阶'],
    enKeyword: 'footsteps soft shoes stone path',
    loop: false,
    durationSec: 5.8,
    channels: 2,
    icon: 'Footprints',
    source: 'builtin',
    fileName: '脚步_石板路_布鞋行走_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '49 KB',
    playable: true,
    wave: buildAssetWave('sfx-066-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-048-03',
    name: '皮鞋 · 瓷砖快步',
    category: '脚步',
    object: '皮鞋',
    action: '瓷砖快步',
    keywords: ['走廊', '皮鞋', '急促', '办公室脚步'],
    enKeyword: 'dress shoes fast footsteps tile',
    loop: false,
    durationSec: 3.1,
    channels: 2,
    icon: 'Footprints',
    source: 'builtin',
    fileName: '脚步_皮鞋_瓷砖快步_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '33 KB',
    playable: true,
    wave: buildAssetWave('sfx-048-03', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-067-01',
    name: '木门 · 缓慢吱响',
    category: '门窗',
    object: '木门',
    action: '缓慢吱响',
    keywords: ['推门', '开门', '木门', '吱呀', '老旧门'],
    enKeyword: 'wooden door slow creak open',
    loop: false,
    durationSec: 4.8,
    channels: 2,
    icon: 'DoorOpen',
    source: 'builtin',
    fileName: '门窗_木门_缓慢吱响_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '80 KB',
    playable: true,
    wave: buildAssetWave('sfx-067-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-016-01',
    name: '木门 · 敲门三声',
    category: '门窗',
    object: '木门',
    action: '敲门三声',
    keywords: ['敲门', '咚咚', '轻敲', '来客'],
    enKeyword: 'wooden door knock three times',
    loop: false,
    durationSec: 1.2,
    channels: 1,
    icon: 'DoorOpen',
    source: 'builtin',
    fileName: '门窗_木门_敲门三声_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '11 KB',
    playable: true,
    wave: buildAssetWave('sfx-016-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-026-01',
    name: '房门 · 用力摔门',
    category: '门窗',
    object: '房门',
    action: '用力摔门',
    keywords: ['摔门', '关门', '砰', '猛关'],
    enKeyword: 'heavy door slam shut',
    loop: false,
    durationSec: 1.4,
    channels: 1,
    icon: 'DoorOpen',
    source: 'builtin',
    fileName: '门窗_房门_用力摔门_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '11 KB',
    playable: true,
    wave: buildAssetWave('sfx-026-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-063-01',
    name: '电灯 · 按下开关',
    category: '日常',
    object: '电灯',
    action: '按下开关',
    keywords: ['开关', '开灯', '关灯', '啪嗒'],
    enKeyword: 'light switch click toggle',
    loop: false,
    durationSec: 0.5,
    channels: 2,
    icon: 'Bell',
    source: 'builtin',
    fileName: '日常_电灯_按下开关_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '4 KB',
    playable: true,
    wave: buildAssetWave('sfx-063-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-007-01',
    name: '茶水 · 倾倒入杯',
    category: '日常',
    object: '茶水',
    action: '倾倒入杯',
    keywords: ['倒茶', '倒水', '茶壶', '斟酒'],
    enKeyword: 'pouring tea into cup',
    loop: false,
    durationSec: 2.1,
    channels: 2,
    icon: 'Bell',
    source: 'builtin',
    fileName: '日常_茶水_倾倒入杯_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '36 KB',
    playable: true,
    wave: buildAssetWave('sfx-007-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-009-01',
    name: '书页 · 翻动纸张',
    category: '日常',
    object: '书页',
    action: '翻动纸张',
    keywords: ['翻书', '翻页', '卷宗', '纸张', '账簿'],
    enKeyword: 'book page turn paper rustle',
    loop: false,
    durationSec: 1.2,
    channels: 1,
    icon: 'FileText',
    source: 'builtin',
    fileName: '日常_书页_翻动纸张_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '12 KB',
    playable: true,
    wave: buildAssetWave('sfx-009-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-005-01',
    name: '刀刃 · 拔刀出鞘',
    category: '打斗',
    object: '刀刃',
    action: '拔刀出鞘',
    keywords: ['刀剑出鞘', '拔刀', '拔剑', '抽刀', '剑锋'],
    enKeyword: 'sword unsheathe metallic draw',
    loop: false,
    durationSec: 0.8,
    channels: 1,
    icon: 'Swords',
    source: 'builtin',
    fileName: '打斗_刀刃_拔刀出鞘_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '8 KB',
    playable: true,
    wave: buildAssetWave('sfx-005-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-006-01',
    name: '刀剑 · 交锋碰撞',
    category: '打斗',
    object: '刀剑',
    action: '交锋碰撞',
    keywords: ['刀剑相击', '兵器碰撞', '格挡', '刀光剑影'],
    enKeyword: 'sword clash metal impact',
    loop: false,
    durationSec: 1.7,
    channels: 2,
    icon: 'Zap',
    source: 'builtin',
    fileName: '打斗_刀剑_交锋碰撞_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '23 KB',
    playable: true,
    wave: buildAssetWave('sfx-006-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-062-01',
    name: '心跳 · 低沉慢搏',
    category: '人物',
    object: '心跳',
    action: '低沉慢搏',
    keywords: ['心跳', '心脏', '紧张', '压迫'],
    enKeyword: 'deep slow heartbeat suspense loop',
    loop: true,
    durationSec: 6.0,
    channels: 2,
    icon: 'AudioLines',
    source: 'builtin',
    fileName: '人物_心跳_低沉慢搏_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '69 KB',
    playable: true,
    wave: buildAssetWave('sfx-062-01', true),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-017-01',
    name: '低音 · 上升骤停重击',
    category: '转场',
    object: '低音',
    action: '上升骤停重击',
    keywords: ['转场', '反转', '悬疑重音', '冲击'],
    enKeyword: 'cinematic riser hit transition',
    loop: false,
    durationSec: 7.6,
    channels: 2,
    icon: 'Zap',
    source: 'builtin',
    fileName: '转场_低音_上升骤停重击_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '81 KB',
    playable: true,
    wave: buildAssetWave('sfx-017-01', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-040-03',
    name: '车门 · 关上',
    category: '交通',
    object: '车门',
    action: '关上',
    keywords: ['关车门', '汽车', '上车'],
    enKeyword: 'car door close thud',
    loop: false,
    durationSec: 0.8,
    channels: 1,
    icon: 'Compass',
    source: 'builtin',
    fileName: '交通_车门_关上_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '8 KB',
    playable: true,
    wave: buildAssetWave('sfx-040-03', false),
    addedAt: '内置基础包',
  },
  {
    id: 'sfx-050-01',
    name: '衣物 · 近身摩擦',
    category: '衣料',
    object: '衣物',
    action: '近身摩擦',
    keywords: ['衣料摩擦', '衣服', '布料', '起身'],
    enKeyword: 'cloth rustle movement foley',
    loop: false,
    durationSec: 1.9,
    channels: 2,
    icon: 'AudioWaveform',
    source: 'builtin',
    fileName: '衣料_衣物_近身摩擦_01.ogg',
    format: 'Ogg Opus 48k',
    sizeLabel: '17 KB',
    playable: true,
    wave: buildAssetWave('sfx-050-01', false),
    addedAt: '内置基础包',
  },
];

/**
 * 构造基础包内置背景音乐清单（12 首，与 schema.sql 初始目录对齐）
 */
export const createBuiltinBgmItems = (): BgmAssetItem[] => [
  {
    id: 'bgm-calm-01',
    name: '晨雾微光（钢琴循环）',
    mood: '平静',
    durationSec: 84,
    loop: true,
    sceneHint: '日常开场、独白铺垫、安静书房或清晨过渡',
    keywords: ['平静', '日常', '铺垫', '钢琴', '安静'],
    source: 'builtin',
    fileName: 'bgm_平静_晨雾微光.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.96 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-happy-01',
    name: '市集晴风（轻快木吉他）',
    mood: '欢快',
    durationSec: 76,
    loop: true,
    sceneHint: '轻松对白、喜剧节奏、热闹街巷或日常插科打诨',
    keywords: ['欢快', '轻松', '日常', '明快'],
    source: 'builtin',
    fileName: 'bgm_欢快_市集晴风.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.88 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-lyric-01',
    name: '长街寄信（大提琴抒情）',
    mood: '抒情',
    durationSec: 92,
    loop: true,
    sceneHint: '深情独白、重逢回忆、感情升温段落',
    keywords: ['抒情', '回忆', '温暖', '情感'],
    source: 'builtin',
    fileName: 'bgm_抒情_长街寄信.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '1.05 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-heal-01',
    name: '檐下暖茶（柔弦治愈）',
    mood: '治愈',
    durationSec: 80,
    loop: true,
    sceneHint: '和解收尾、深夜宽慰、温柔收束氛围',
    keywords: ['治愈', '温柔', '和解', '暖心'],
    source: 'builtin',
    fileName: 'bgm_治愈_檐下暖茶.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.92 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-tense-01',
    name: '箭在弦上（低鼓推进）',
    mood: '紧张',
    durationSec: 78,
    loop: true,
    sceneHint: '对峙谈判、倒计时压迫、一触即发的冲突前奏',
    keywords: ['紧张', '鼓点', '推进', '对峙', '压迫'],
    source: 'builtin',
    fileName: 'bgm_紧张_箭在弦上.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.90 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-suspense-01',
    name: '雾巷残灯（低弦悬疑）',
    mood: '悬疑',
    durationSec: 88,
    loop: true,
    sceneHint: '破案推理、夜探旧宅、暗线浮现与试探对话',
    keywords: ['悬疑', '低弦', '铺底', '推理', '暗线'],
    source: 'builtin',
    fileName: 'bgm_悬疑_雾巷残灯.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '1.01 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-sad-01',
    name: '旧雨未停（孤琴悲伤）',
    mood: '悲伤',
    durationSec: 86,
    loop: true,
    sceneHint: '离别、遗憾、人物失落与内心崩塌',
    keywords: ['悲伤', '离别', '遗憾', '低落'],
    source: 'builtin',
    fileName: 'bgm_悲伤_旧雨未停.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.98 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-tragic-01',
    name: '残旗孤影（弦乐悲壮）',
    mood: '悲壮',
    durationSec: 90,
    loop: true,
    sceneHint: '绝境死守、明知不可为而为之的牺牲时刻',
    keywords: ['悲壮', '牺牲', '古风', '决绝'],
    source: 'builtin',
    fileName: 'bgm_悲壮_残旗孤影.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '1.03 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-epic-01',
    name: '山河起势（管弦宏伟）',
    mood: '宏伟',
    durationSec: 82,
    loop: true,
    sceneHint: '大场面揭幕、终章高潮、世界观展开',
    keywords: ['宏伟', '史诗', '高潮', '管弦'],
    source: 'builtin',
    fileName: 'bgm_宏伟_山河起势.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.94 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-inspire-01',
    name: '破晓前路（明朗弦乐）',
    mood: '励志',
    durationSec: 79,
    loop: true,
    sceneHint: '逆风翻盘、决心再出发、希望重燃',
    keywords: ['励志', '逆转', '希望', '燃'],
    source: 'builtin',
    fileName: 'bgm_励志_破晓前路.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.91 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-dynamic-01',
    name: '霓虹疾行（节奏律动）',
    mood: '动感',
    durationSec: 74,
    loop: true,
    sceneHint: '追逐、现代都市快剪、高节奏动作戏',
    keywords: ['动感', '追逐', '都市', '快节奏'],
    source: 'builtin',
    fileName: 'bgm_动感_霓虹疾行.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.85 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
  {
    id: 'bgm-humor-01',
    name: '歪打正着（拨弦幽默）',
    mood: '幽默',
    durationSec: 70,
    loop: true,
    sceneHint: '反差搞笑、尴尬名场面、轻松吐槽',
    keywords: ['幽默', '搞笑', '反差', '俏皮'],
    source: 'builtin',
    fileName: 'bgm_幽默_歪打正着.ogg',
    format: 'Ogg Opus 96k',
    sizeLabel: '0.81 MB',
    playable: true,
    addedAt: '内置基础包（CC0）',
  },
];

/**
 * 构造超过 100 条音效与 55 首配乐的分页验收数据集（用于校验 50/100 分页与全选不扩展）
 */
export const buildLargeAssetCatalog = (
  extraSfxCount = 85,
  extraBgmCount = 46
): { sfxItems: SfxAssetItem[]; bgmItems: BgmAssetItem[] } => {
  const baseSfx = createBuiltinSfxItems();
  const baseBgm = createBuiltinBgmItems();
  const extraSfx: SfxAssetItem[] = [];
  const extraBgm: BgmAssetItem[] = [];

  for (let i = 1; i <= extraSfxCount; i += 1) {
    const category = SFX_CATEGORIES[i % SFX_CATEGORIES.length];
    const indexLabel = String(i).padStart(3, '0');
    const loop = i % 3 === 0;
    extraSfx.push({
      id: `sfx-batch-${indexLabel}`,
      name: `${category} · 分页演示音效 ${indexLabel}`,
      category,
      object: category,
      action: `分页演示 ${indexLabel}`,
      keywords: [category, `演示${indexLabel}`, loop ? '循环' : '单次'],
      loop,
      durationSec: Number((1.2 + (i % 9) * 0.8).toFixed(1)),
      channels: 2,
      icon: CATEGORY_ICON_MAP[category],
      source: 'builtin',
      fileName: `${category}_演示音效_${indexLabel}.ogg`,
      format: 'Ogg Opus 48k',
      sizeLabel: `${18 + (i % 120)} KB`,
      playable: true,
      wave: buildAssetWave(`sfx-batch-${indexLabel}`, loop),
      addedAt: '演示批次',
    });
  }

  for (let i = 1; i <= extraBgmCount; i += 1) {
    const mood = BGM_MOODS[i % BGM_MOODS.length];
    const indexLabel = String(i).padStart(3, '0');
    extraBgm.push({
      id: `bgm-batch-${indexLabel}`,
      name: `${mood}序曲 ${indexLabel}（分页演示）`,
      mood,
      durationSec: 64 + (i % 35),
      loop: i % 4 !== 0,
      sceneHint: `适用于${mood}场景的分页演示配乐 #${indexLabel}`,
      keywords: [mood, `配乐${indexLabel}`],
      source: 'builtin',
      fileName: `bgm_${mood}_${indexLabel}.ogg`,
      format: 'Ogg Opus 96k',
      sizeLabel: `${(0.75 + (i % 5) * 0.08).toFixed(2)} MB`,
      playable: true,
      addedAt: '演示批次',
    });
  }

  return {
    sfxItems: [...baseSfx, ...extraSfx],
    bgmItems: [...baseBgm, ...extraBgm],
  };
};

const cloneSfx = (item: SfxAssetItem): SfxAssetItem => ({
  ...item,
  keywords: [...item.keywords],
  wave: [...item.wave],
});

const cloneBgm = (item: BgmAssetItem): BgmAssetItem => ({
  ...item,
  keywords: [...item.keywords],
});

/**
 * 构造隔离的本地演示素材库服务适配器，支持内置移除保留、真实可播判断与分页追加失败重试
 */
export const createDemoAssetLibraryService = (options?: {
  sfxItems?: SfxAssetItem[];
  bgmItems?: BgmAssetItem[];
  unplayableIds?: readonly string[];
  failOnceCatalog?: boolean;
  failOnceAppend?: boolean;
  alwaysFailAppend?: boolean;
}): AssetLibraryService => {
  const unplayableSet = new Set(options?.unplayableIds ?? []);
  const applyPlayableFlag = <T extends AssetLibraryItem>(item: T): T =>
    unplayableSet.has(item.id) ? { ...item, playable: false, audioUrl: undefined } : item;

  let sfxCatalog = (options?.sfxItems ?? createBuiltinSfxItems()).map((item) => applyPlayableFlag(cloneSfx(item)));
  let bgmCatalog = (options?.bgmItems ?? createBuiltinBgmItems()).map((item) => applyPlayableFlag(cloneBgm(item)));
  const removedBuiltinIds = new Set<string>();
  const generatedUrls = new Map<string, string>();
  let shouldFailCatalogOnce = Boolean(options?.failOnceCatalog);
  let shouldFailAppendOnce = Boolean(options?.failOnceAppend);
  const alwaysFailAppend = Boolean(options?.alwaysFailAppend);
  let seq = 1;

  const getAssetCounts = (): { bgmCount: number; sfxCount: number } => ({
    bgmCount: bgmCatalog.length,
    sfxCount: sfxCatalog.length,
  });

  const resolvePlayableAudioUrl = (item: AssetLibraryItem): string | undefined => {
    if (!item.playable) return undefined;
    if (item.audioUrl) return item.audioUrl;
    if (item.source !== 'builtin') return undefined;

    const cached = generatedUrls.get(item.id);
    if (cached) return cached;

    const kind: SfxPreviewPresetKind =
      'mood' in item ? 'bgm' : inferSfxPreviewKind(`${item.name} ${item.category} ${item.keywords.join(' ')}`);
    const seconds = 'mood' in item ? 6 : Math.max(0.8, Math.min(8, item.durationSec));
    const file = makeSfxPreview(kind, seconds, item.id, `${item.id}.wav`);
    const url =
      typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(file)
        : `mock-asset-audio://${item.id}.wav`;
    generatedUrls.set(item.id, url);
    return url;
  };

  return {
    async fetchCatalog() {
      if (shouldFailCatalogOnce) {
        shouldFailCatalogOnce = false;
        throw new Error('素材库读取失败（模拟首次失败，点击重试可恢复）');
      }
      return {
        sfxItems: sfxCatalog.filter((item) => !removedBuiltinIds.has(item.id)).map(cloneSfx),
        bgmItems: bgmCatalog.filter((item) => !removedBuiltinIds.has(item.id)).map(cloneBgm),
      };
    },

    async loadNextPage(_tab: AssetLibraryTab, _nextOffset: number): Promise<void> {
      if (alwaysFailAppend) {
        throw new Error('加载更多素材失败，请重试');
      }
      if (shouldFailAppendOnce) {
        shouldFailAppendOnce = false;
        throw new Error('加载更多素材失败（模拟首次追加失败，点击重试可恢复）');
      }
    },

    getAssetCounts,
    resolvePlayableAudioUrl,

    async importSfxAsset(input: ImportSfxInput): Promise<SfxAssetItem> {
      const cleanName = input.name.trim() || input.fileName.replace(/\.[^.]+$/, '') || '未命名音效';
      const id = `sfx-local-${Date.now()}-${seq++}`;
      const normalizedKeywords = Array.from(
        new Set([cleanName, ...input.keywords.map((kw) => kw.trim()).filter(Boolean)])
      );
      const prompt = input.prompt?.trim() || undefined;
      const created: SfxAssetItem = {
        id,
        name: cleanName,
        category: input.category,
        object: cleanName.split(/[·\s]/)[0] || cleanName,
        action: cleanName.split(/[·\s]/).slice(1).join(' ') || (prompt ? '千问生成' : '外部导入'),
        keywords: normalizedKeywords,
        enKeyword: input.enKeyword?.trim() || undefined,
        prompt,
        loop: input.loop,
        durationSec: Number((input.durationSec > 0 ? input.durationSec : 1).toFixed(1)),
        channels: prompt ? 1 : 2,
        icon: input.icon ?? CATEGORY_ICON_MAP[input.category],
        source: prompt ? 'qwen' : 'local',
        fileName: input.fileName || `${cleanName}.wav`,
        format: input.format || '本地音频',
        sizeLabel: input.sizeLabel || '本地导入',
        playable: Boolean(input.audioUrl),
        audioUrl: input.audioUrl,
        wave: buildAssetWave(id + cleanName, input.loop),
        addedAt: prompt ? '刚刚生成' : '刚刚导入',
      };
      sfxCatalog.unshift(created);
      return cloneSfx(created);
    },

    async importBgmAsset(input: ImportBgmInput): Promise<BgmAssetItem> {
      const cleanName = input.name.trim() || input.fileName.replace(/\.[^.]+$/, '') || '未命名配乐';
      const id = `bgm-local-${Date.now()}-${seq++}`;
      const normalizedKeywords = Array.from(
        new Set([input.mood, cleanName, ...input.keywords.map((kw) => kw.trim()).filter(Boolean)])
      );
      const created: BgmAssetItem = {
        id,
        name: cleanName,
        mood: input.mood,
        durationSec: Math.max(1, Math.round(input.durationSec || 60)),
        loop: input.loop,
        sceneHint: input.sceneHint.trim() || `适用于${input.mood}氛围段落`,
        keywords: normalizedKeywords,
        source: 'local',
        fileName: input.fileName || `${cleanName}.m4a`,
        format: input.format || '本地音频',
        sizeLabel: input.sizeLabel || '本地导入',
        playable: Boolean(input.audioUrl),
        audioUrl: input.audioUrl,
        addedAt: '刚刚导入',
      };
      bgmCatalog.unshift(created);
      return cloneBgm(created);
    },

    async removeAssets(kind: AssetLibraryTab, ids: readonly string[]): Promise<string[]> {
      const requested = new Set(ids);
      const removed: string[] = [];
      const filterList = <T extends AssetLibraryItem>(items: T[]): T[] =>
        items.filter((item) => {
          if (!requested.has(item.id)) return true;
          removed.push(item.id);
          if (item.source === 'builtin') {
            removedBuiltinIds.add(item.id);
          }
          const cached = generatedUrls.get(item.id);
          if (cached?.startsWith('blob:')) {
            URL.revokeObjectURL(cached);
          }
          generatedUrls.delete(item.id);
          return false;
        });

      if (kind === 'sfx') {
        sfxCatalog = filterList(sfxCatalog);
      } else {
        bgmCatalog = filterList(bgmCatalog);
      }
      return removed;
    },
  };
};

const commonFields = (row: LibraryItem) => {
  return {
    id: row.id,
    name: row.name,
    keywords: row.keywords,
    durationSec: row.durationMs / 1000,
    loop: row.loop,
    addedAt: row.addedAt ? new Date(row.addedAt).toLocaleString() : '',
    fileName: row.fileName,
    format: row.format,
    sizeLabel: row.sizeLabel,
    playable: row.hasAudio,
  };
};
const sfxItem = (row: LibraryItem): SfxAssetItem => ({
  ...commonFields(row),
  source: row.source,
  object: row.objectName,
  action: row.actionName,
  category: row.groupName as SfxCategory,
  prompt: row.description,
  icon: 'Volume2',
  wave: row.wave,
});
const bgmItem = (row: LibraryItem): BgmAssetItem => ({
  ...commonFields(row),
  source: row.source === 'builtin' ? 'builtin' : 'local',
  mood: row.groupName as BgmMood,
  sceneHint: row.sceneHint,
});

const importLocal = async (input: ImportSfxInput | ImportBgmInput, file?: File) => {
  if (!file) throw new Error('请选择本地音频文件。');
  const bytes = await file.arrayBuffer();
  // 先验证客户端确实可以解码，保存时主进程再独立核实文件内容和时长。
  const decoder = new OfflineAudioContext(1, 1, 16000);
  const decoded = await decoder.decodeAudioData(bytes.slice(0)).catch(() => null);
  if (!decoded?.length) throw new Error('无法解码音频，请检查文件是否完整。');
  return desktopBridge().library.importAsset({
    kind: 'category' in input ? 'sfx' : 'bgm',
    name: input.name,
    groupName: 'category' in input ? input.category : input.mood,
    sceneHint: 'sceneHint' in input ? input.sceneHint : '',
    keywords: input.keywords,
    loop: input.loop,
    fileName: file.name,
    audio: new Uint8Array(bytes),
  });
};
let catalogCounts = { sfxCount: 0, bgmCount: 0 };
const desktopAssets: AssetLibraryService = {
  async fetchCatalog() {
    const library = desktopBridge().library;
    const [rows, packAvailable] = await Promise.all([library.assets(), library.packStatus()]);
    const sfxItems = rows.filter((row) => row.kind === 'sfx').map(sfxItem);
    const bgmItems = rows.filter((row) => row.kind === 'bgm').map(bgmItem);
    catalogCounts = { sfxCount: sfxItems.length, bgmCount: bgmItems.length };
    return { sfxItems, bgmItems, packAvailable };
  },
  async loadNextPage() {
    /* 复用已读的本地快照。 */
  },
  getAssetCounts: () => ({ ...catalogCounts }),
  resolvePlayableAudioUrl: (item) => item.audioUrl,
  async importSfxAsset(input, file) {
    const item = sfxItem(await importLocal(input, file));
    catalogCounts.sfxCount++;
    return item;
  },
  async importBgmAsset(input, file) {
    const item = bgmItem(await importLocal(input, file));
    catalogCounts.bgmCount++;
    return item;
  },
  async removeAssets(kind, ids) {
    const removed = await desktopBridge().library.removeAssets(kind, ids);
    catalogCounts[kind === 'sfx' ? 'sfxCount' : 'bgmCount'] -= removed.length;
    return removed;
  },
};
let activeAssetLibraryService: AssetLibraryService = desktopAssets;

/**
 * 读取当前素材库数据服务适配器
 */
export const getAssetLibraryService = (): AssetLibraryService => activeAssetLibraryService;

/**
 * 替换素材库数据服务适配器（供主进程服务接入、单元测试或开发场景切换使用）
 */
export const setAssetLibraryService = (service: AssetLibraryService): void => {
  activeAssetLibraryService = service;
};

/**
 * 恢复正式桌面素材服务适配器
 */
export const resetAssetLibraryService = (): void => {
  activeAssetLibraryService = desktopAssets;
};
