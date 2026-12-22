/**
 * 面向浏览器设置页的 Typert Remote 服务：提供各 Preset 接管状态、一键开关与已有 ACC 压缩统计。
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import {
  readPresetCompactionStatuses,
  setAllPresetsAccEnabled,
  setPresetAccEnabled as setOnePresetAccEnabled,
} from './preset-toggle.ts'
import { collectAccStats } from './stats.ts'
import type { AccOverviewSnapshot } from './types.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** ACC 控制与统计 Remote 服务。 */
    activeCompression: AccCompactionRemote
  }
}

/** 供设置页查询压缩统计与批量切换 Preset 内置压缩的 Host Remote 服务。 */
export class AccCompactionRemote extends TypertRemoteService {
  static inject = ['sessions', 'typert']

  constructor(ctx: Context) {
    super(ctx, 'activeCompression', { namespace: 'activeCompression' })
  }

  /**
   * 拉取全部可编辑 Preset 的接管状态及所有 `acc/compress` 统计记录。
   * @param signal - 浏览器请求取消信号。
   * @returns Preset 开关状态、全量汇总指标与明细行。
   */
  @Remote
  async overview(signal: AbortSignal): Promise<AccOverviewSnapshot> {
    signal.throwIfAborted()
    const { writable, presets } = readPresetCompactionStatuses(this.ctx)
    const { summary, rows, cache } = await collectAccStats(this.ctx, signal)
    return {
      writable,
      presets,
      allPresetsAccReady: presets.length > 0 && presets.every(preset => preset.accReady),
      summary,
      rows,
      cache,
    }
  }

  /**
   * 关闭或恢复可编辑 Preset 的内置自动压缩与 `/compact` 命令，并实时重载。
   * @param enabled - `true` 关闭内置压缩并隐藏 `/compact`；`false` 恢复原生配置。
   * @param entryId - 空串切换全部；否则只切换这个 Profile Loader 条目。
   * @param signal - 浏览器请求取消信号。
   * @returns 更新后的最新控制状态与统计快照。
   * @throws {RemoteError} `activeCompression/toggle-failed`：配置不可写、写入或重载失败。
   */
  @Remote
  async setPresetsAccEnabled(enabled: boolean, entryId: string, signal: AbortSignal): Promise<AccOverviewSnapshot> {
    signal.throwIfAborted()
    try {
      if (entryId === '') await setAllPresetsAccEnabled(this.ctx, enabled)
      else await setOnePresetAccEnabled(this.ctx, entryId, enabled)
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error)
      throw new RemoteError('activeCompression/toggle-failed', message, { message })
    }
    return await this.overview(signal)
  }
}
