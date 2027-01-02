// The order of the Log sheet's kinds: the owner's own when Settings has it
// turned on, otherwise by how often each is logged.
import { device } from './db'
import { categoryLogCounts } from './events'
import { LOG_KINDS, type LogKind } from './log-kinds'
import { applyStoredOrder, BLOOM_ORDER_ON_PREF, BLOOM_ORDER_PREF, orderByFrequency } from './bloom-order'

export async function byUse(): Promise<LogKind[]> {
  const counts = await categoryLogCounts()
  return orderByFrequency(LOG_KINDS, (k) => counts[k.category] ?? 0)
}

export async function loadLogOrder(): Promise<{ kinds: LogKind[]; custom: boolean }> {
  const on = (await device.get<boolean>('prefs', BLOOM_ORDER_ON_PREF)) === true
  const saved = on ? await device.get<string[]>('prefs', BLOOM_ORDER_PREF) : undefined
  if (saved) return { kinds: applyStoredOrder(LOG_KINDS, saved, (k) => k.kind), custom: true }
  return { kinds: await byUse(), custom: false }
}
