import { VOICE_RATES } from '@foleystage/shared';
import type { CloneSlot } from '@/types';

/** 只读判断下一步，不购买、不训练、不启用。提交前必须重新读取服务端状态。 */
export function checkCloneSlot(
  slot: CloneSlot | null,
  operation: {
    action: 'train' | 'activate';
    accountScope: string;
    slotId: string;
    version: string;
    authorized: boolean;
    previous: 'none' | 'sending' | 'unknown' | 'received' | 'ready';
  }
):
  | 'recover'
  | 'no_slot'
  | 'stale'
  | 'unauthorized'
  | 'expired'
  | 'locked'
  | 'no_quota'
  | 'confirm_overwrite'
  | 'confirm_train'
  | 'not_trained'
  | 'activated'
  | 'check_balance'
  | 'insufficient'
  | 'confirm_activation' {
  if (operation.previous !== 'none') return 'recover';
  if (!operation.authorized) return 'unauthorized';
  if (!slot) return 'no_slot';
  if (
    !slot.accountScope ||
    slot.accountScope !== operation.accountScope ||
    !slot.id ||
    slot.id !== operation.slotId ||
    !slot.version ||
    slot.version !== operation.version
  )
    return 'stale';
  if (!(slot.expiresAt > Date.now())) return 'expired';
  if (operation.action === 'train') {
    if (slot.activated && slot.billing === 'postpaid') return 'locked';
    if (slot.remaining === null || !Number.isSafeInteger(slot.remaining) || slot.remaining <= 0) return 'no_quota';
    return slot.trained ? 'confirm_overwrite' : 'confirm_train';
  }
  if (!slot.trained) return 'not_trained';
  if (slot.activated || slot.billing === 'prepaid') return 'activated';
  if (slot.balanceYuan === null || !Number.isFinite(slot.balanceYuan)) return 'check_balance';
  return slot.balanceYuan < VOICE_RATES.arkSlotYuan ? 'insufficient' : 'confirm_activation';
}
