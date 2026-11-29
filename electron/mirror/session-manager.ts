import { EventEmitter } from 'events'
import type { MirrorState, QualityPreset } from '../types'
import { DeviceSession } from './device-session'

type SessionAction = 'start' | 'stop' | 'restart'

function idleState(serial: string): MirrorState {
  return { serial, status: 'idle', videoWidth: 0, videoHeight: 0, fps: 0, bitrateKbps: 0, displayPower: true }
}

export class SessionManager extends EventEmitter {
  private sessions = new Map<string, DeviceSession>()
  private transitions = new Map<string, { action: SessionAction; task: Promise<MirrorState> }>()
  private adbPath: string | null = null
  private quality: QualityPreset = '720p'
  private syncControlEnabled = false

  setAdbPath(adbPath: string | null): void {
    this.adbPath = adbPath
  }

  getQuality(): QualityPreset {
    return this.quality
  }

  isSyncControlEnabled(): boolean {
    return this.syncControlEnabled
  }

  setSyncControlEnabled(enabled: boolean): void {
    if (this.syncControlEnabled === enabled) return
    this.syncControlEnabled = enabled
    if (!enabled) {
      for (const session of this.sessions.values()) {
        session.releaseActivePointers()
      }
    }
  }

  getSession(serial: string): DeviceSession | undefined {
    return this.sessions.get(serial)
  }

  getRunningSessions(): DeviceSession[] {
    return Array.from(this.sessions.values()).filter((s) => s.getState().status === 'running')
  }

  getAllStates(): MirrorState[] {
    return Array.from(this.sessions.values()).map((s) => s.getState())
  }

  async startMirror(serial: string): Promise<MirrorState> {
    if (!this.adbPath) {
      throw new Error('尚未检测到有效的 adb 路径')
    }

    const current = this.sessions.get(serial)?.getState()
    const transition = this.transitions.get(serial)
    if (transition?.action !== 'stop' && (current?.status === 'running' || current?.status === 'starting')) return current
    if (transition?.action === 'start' || transition?.action === 'restart') return transition.task
    return this.transition(serial, 'start')
  }

  async stopMirror(serial: string): Promise<void> {
    const transition = this.transitions.get(serial)
    if (!transition && !this.sessions.has(serial)) return
    await (transition?.action === 'stop' ? transition.task : this.transition(serial, 'stop'))
  }

  async setQuality(quality: QualityPreset): Promise<void> {
    if (this.quality === quality) return
    this.quality = quality

    const toRestart = this.getTrackedSerials().filter((serial) => {
      const action = this.transitions.get(serial)?.action
      if (action === 'restart') return true
      if (action === 'stop') return false
      const status = this.sessions.get(serial)?.getState().status
      return status === 'running' || status === 'starting'
    })
    await Promise.all(toRestart.map((serial) => this.transition(serial, 'restart')))
  }

  async handleDeviceRemoved(serial: string): Promise<void> {
    await this.stopMirror(serial)
  }

  async stopAll(): Promise<void> {
    await Promise.all(this.getTrackedSerials().map((serial) => this.stopMirror(serial)))
  }

  private getTrackedSerials(): string[] {
    return Array.from(new Set([...this.sessions.keys(), ...this.transitions.keys()]))
  }

  private transition(serial: string, action: SessionAction): Promise<MirrorState> {
    const previous = this.transitions.get(serial)?.task ?? Promise.resolve()
    let stopping: Promise<void> | undefined
    const task: Promise<MirrorState> = previous
      .catch(() => undefined)
      .then(async () => {
        // 同设备的后续操作可以取代队列中的操作，已经开始的清理仍需完成。
        if (this.transitions.get(serial)?.task !== task) {
          await stopping
          return this.sessions.get(serial)?.getState() ?? idleState(serial)
        }

        const existing = this.sessions.get(serial)
        if (existing) await this.removeSession(serial, existing)

        if (action === 'stop' || this.transitions.get(serial)?.task !== task) return idleState(serial)
        return this.createSession(serial)
      })
      .finally(() => {
        if (this.transitions.get(serial)?.task === task) this.transitions.delete(serial)
      })
    this.transitions.set(serial, { action, task })

    // 停止不能排在未完成的启动后面，否则推送和握手无法及时取消。
    if (action !== 'start') {
      stopping = this.sessions.get(serial)?.stop()
      void stopping?.catch(() => undefined)
    }
    return task
  }

  private async createSession(serial: string): Promise<MirrorState> {
    if (!this.adbPath) throw new Error('尚未检测到有效的 adb 路径')
    const session = new DeviceSession(serial, this.adbPath, this.quality)
    this.sessions.set(serial, session)

    session.on('state', (state: MirrorState) => {
      if (this.sessions.get(serial) === session) this.emit('state', state)
    })
    this.emit('session-created', session)

    await session.start()
    return session.getState()
  }

  private async removeSession(serial: string, session: DeviceSession): Promise<void> {
    await session.stop()
    if (this.sessions.get(serial) !== session) return
    session.removeAllListeners()
    this.sessions.delete(serial)
    this.emit('state', idleState(serial))
  }
}
