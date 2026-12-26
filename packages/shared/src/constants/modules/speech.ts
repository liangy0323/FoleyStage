/** 配音引擎计费说明只允许打开下列官方页面。 */
export const SPEECH_PRICE_LINKS = {
  qwen: 'https://help.aliyun.com/zh/model-studio/model-pricing',
  ark: 'https://docs.volcengine.com/docs/ark/model-pricing?lang=zh&redirect=1',
  voice: 'https://docs.volcengine.com/docs/doubao-voice/billing-instructions?lang=zh',
} as const;

/** 语音服务配置指引只允许打开官方控制台及文档。 */
export const SPEECH_SETUP_LINKS = {
  qwenKey: 'https://help.aliyun.com/zh/model-studio/get-api-key',
  workspace: 'https://help.aliyun.com/zh/model-studio/obtain-the-app-id-and-workspace-id',
  arkKey: 'https://console.volcengine.com/ark/region:cn-beijing/apiKey',
  iam: 'https://console.volcengine.com/iam',
  speakers: 'https://docs.volcengine.com/docs/doubao-voice/list-speakers-large-model-sound-list-new-interface?lang=zh',
} as const;

/** 火山官方头像目录，仅开放此目录下的图片。 */
export const ARK_AVATAR_BASE =
  'https://lf3-static.bytednsdoc.com/obj/eden-cn/lm_hz_ihsph/ljhwZthlaukjlkulzlp/portal/bigtts/avatar/';

export const SPEECH_REFERENCE_LIMITS = { qwen: 3, ark: 6 } as const;

/** 北京地域公开单价快照。账户优惠、剩余名额及实际费用以服务方账单为准。 */
export const VOICE_RATES = {
  version: 'beijing-2026-12-26',
  nextInputYuanPerMillion: 6,
  nextOutputYuanPerMillion: 12,
  plusMicrosPerUnit: 140,
  arkYuanPerMinute: 1,
  arkSlotYuan: 138,
} as const;
