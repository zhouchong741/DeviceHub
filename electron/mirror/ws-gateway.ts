import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'http'
import { URL } from 'url'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { MirrorState } from '../types'
import type { DeviceSession, VideoFramePacket } from './device-session'
import type { SessionManager } from './session-manager'

const WS_MSG_SESSION_META = 0x01
const WS_MSG_VIDEO_FRAME = 0x02
const WS_MSG_STATE = 0x03
const MIRROR_PATH = '/mirror'
const TICKET_TTL_MS = 15_000
const MAX_PENDING_TICKETS = 256
// 包含文本经 JSON 转义后的开销，仍可传输 scrcpy 支持的最长剪贴板内容。
const MAX_CONTROL_PAYLOAD_BYTES = 2 * 1024 * 1024
const MAX_POINTER_ID = 0xffffffffffffffffn

interface WsTicket {
  serial: string
  origin: string
  expiresAt: number
}

type ClientControlMessage =
  | { type: 'touch'; action: 'down' | 'move' | 'up'; pointerId?: string | number; xRatio: number; yRatio: number }
  | { type: 'scroll'; xRatio: number; yRatio: number; hScroll: number; vScroll: number }
  | { type: 'key'; action: 'down' | 'up'; keycode: number; repeat?: number; metaState?: number }
  | { type: 'nav'; key: 'back' | 'home' | 'app_switch' }
  | { type: 'text'; text: string }
  | { type: 'clipboard'; text: string; paste?: boolean }
  | { type: 'displayPower'; on: boolean }
  | { type: 'rotate' }

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isInt32(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff
}

function isPointerId(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0
  return typeof value === 'string' && /^[0-9]{1,20}$/.test(value) && BigInt(value) <= MAX_POINTER_ID
}

function isClientControlMessage(value: unknown): value is ClientControlMessage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const msg = value as Record<string, unknown>
  switch (msg.type) {
    case 'touch':
      return (
        (msg.action === 'down' || msg.action === 'move' || msg.action === 'up') &&
        (msg.pointerId === undefined || isPointerId(msg.pointerId)) &&
        isFiniteNumber(msg.xRatio) &&
        isFiniteNumber(msg.yRatio)
      )
    case 'scroll':
      return (
        isFiniteNumber(msg.xRatio) &&
        isFiniteNumber(msg.yRatio) &&
        isFiniteNumber(msg.hScroll) &&
        isFiniteNumber(msg.vScroll)
      )
    case 'key':
      return (
        (msg.action === 'down' || msg.action === 'up') &&
        isInt32(msg.keycode) &&
        (msg.repeat === undefined || isInt32(msg.repeat)) &&
        (msg.metaState === undefined || isInt32(msg.metaState))
      )
    case 'nav':
      return msg.key === 'back' || msg.key === 'home' || msg.key === 'app_switch'
    case 'text':
      return typeof msg.text === 'string'
    case 'clipboard':
      return typeof msg.text === 'string' && (msg.paste === undefined || typeof msg.paste === 'boolean')
    case 'displayPower':
      return typeof msg.on === 'boolean'
    case 'rotate':
      return true
    default:
      return false
  }
}

function encodeSessionMetaPacket(width: number, height: number): Buffer {
  const buf = Buffer.allocUnsafe(9)
  buf.writeUInt8(WS_MSG_SESSION_META, 0)
  buf.writeUInt32BE(width, 1)
  buf.writeUInt32BE(height, 5)
  return buf
}

function encodeVideoFramePacket(frame: VideoFramePacket): Buffer {
  const flags = (frame.isConfig ? 0x01 : 0) | (frame.isKeyFrame ? 0x02 : 0)
  const buf = Buffer.allocUnsafe(10 + frame.payload.length)
  buf.writeUInt8(WS_MSG_VIDEO_FRAME, 0)
  buf.writeUInt8(flags, 1)
  buf.writeBigUInt64BE(frame.ptsUs, 2)
  frame.payload.copy(buf, 10)
  return buf
}

function encodeStatePacket(state: MirrorState): Buffer {
  const json = Buffer.from(JSON.stringify(state), 'utf-8')
  const buf = Buffer.allocUnsafe(1 + json.length)
  buf.writeUInt8(WS_MSG_STATE, 0)
  json.copy(buf, 1)
  return buf
}

export class MirrorWsGateway {
  private wss: WebSocketServer | null = null
  private port = 0
  private clientsBySerial = new Map<string, Set<WebSocket>>()
  private boundSessions = new WeakSet<DeviceSession>()
  private tickets = new Map<string, WsTicket>()
  private authorizedUpgrades = new WeakMap<IncomingMessage, string>()

  constructor(private readonly sessionManager: SessionManager) {
    this.sessionManager.on('session-created', (session: DeviceSession) => {
      this.bindSession(session)
    })
  }

  start(): Promise<number> {
    if (this.wss) return Promise.resolve(this.port)
    return new Promise((resolve, reject) => {
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        path: MIRROR_PATH,
        perMessageDeflate: false,
        maxPayload: MAX_CONTROL_PAYLOAD_BYTES,
        verifyClient: ({ req }: { req: IncomingMessage }) => this.authorizeUpgrade(req)
      })

      wss.once('listening', () => {
        const addr = wss.address()
        this.port = typeof addr === 'object' && addr ? addr.port : 0
        this.wss = wss
        resolve(this.port)
      })

      wss.once('error', reject)
      wss.on('connection', (ws, req) => this.handleConnection(ws, req))
    })
  }

  getWsUrl(serial: string, origin: string): string {
    if (!this.wss) throw new Error('投屏网关尚未启动')
    if (!serial || !origin || !this.hasActiveSession(serial)) throw new Error('投屏会话已不可用')

    const now = Date.now()
    for (const [token, ticket] of this.tickets) {
      if (ticket.expiresAt <= now) this.tickets.delete(token)
    }
    if (this.tickets.size >= MAX_PENDING_TICKETS) throw new Error('投屏连接过多，请稍后重试')

    const token = randomBytes(32).toString('base64url')
    this.tickets.set(token, { serial, origin, expiresAt: now + TICKET_TTL_MS })
    const url = new URL(MIRROR_PATH, `ws://127.0.0.1:${this.port}`)
    url.searchParams.set('serial', serial)
    url.searchParams.set('ticket', token)
    return url.href
  }

  async stop(): Promise<void> {
    if (!this.wss) return
    const wss = this.wss
    this.wss = null
    this.port = 0
    this.tickets.clear()
    for (const set of this.clientsBySerial.values()) {
      for (const ws of set) {
        ws.terminate()
      }
    }
    this.clientsBySerial.clear()
    await new Promise<void>((resolve) => wss.close(() => resolve()))
  }

  private hasActiveSession(serial: string): boolean {
    const status = this.sessionManager.getSession(serial)?.getState().status
    return status === 'starting' || status === 'running'
  }

  private authorizeUpgrade(req: IncomingMessage): boolean {
    if (!this.wss || !req.url || typeof req.headers.origin !== 'string') return false
    const url = URL.parse(req.url, 'http://127.0.0.1')
    if (!url || url.pathname !== MIRROR_PATH) return false

    const serial = url.searchParams.get('serial')
    const token = url.searchParams.get('ticket')
    if (!serial || !token) return false
    const ticket = this.tickets.get(token)
    if (!ticket) return false
    if (ticket.expiresAt <= Date.now()) {
      this.tickets.delete(token)
      return false
    }
    if (ticket.serial !== serial || ticket.origin !== req.headers.origin || !this.hasActiveSession(serial)) return false

    this.tickets.delete(token)
    this.authorizedUpgrades.set(req, serial)
    return true
  }

  private bindSession(session: DeviceSession): void {
    if (this.boundSessions.has(session)) return
    this.boundSessions.add(session)

    session.on('session-resize', ({ width, height }: { width: number; height: number }) => {
      this.broadcast(session.serial, encodeSessionMetaPacket(width, height))
    })

    session.on('frame', (frame: VideoFramePacket) => {
      this.broadcast(session.serial, encodeVideoFramePacket(frame))
    })

    session.on('state', (state: MirrorState) => {
      this.broadcast(session.serial, encodeStatePacket(state))
    })
  }

  private handleConnection(ws: WebSocket, req: IncomingMessage): void {
    ws.on('error', () => ws.terminate())
    const serial = this.authorizedUpgrades.get(req)
    this.authorizedUpgrades.delete(req)
    if (!serial) {
      ws.close(1008, 'Unauthorized')
      return
    }

    let set = this.clientsBySerial.get(serial)
    if (!set) {
      set = new Set()
      this.clientsBySerial.set(serial, set)
    }
    set.add(ws)

    const session = this.sessionManager.getSession(serial)
    if (session) {
      this.bindSession(session)
      const state = session.getState()
      this.safeSend(ws, encodeStatePacket(state))
      if (state.videoWidth > 0 && state.videoHeight > 0) {
        this.safeSend(ws, encodeSessionMetaPacket(state.videoWidth, state.videoHeight))
        const cachedConfig = session.getLastConfigPayload()
        if (cachedConfig) {
          this.safeSend(
            ws,
            encodeVideoFramePacket({
              isConfig: true,
              isKeyFrame: false,
              ptsUs: 0n,
              payload: cachedConfig
            })
          )
        }
        // 仅在编码器完成首帧初始化之后才可请求关键帧，避免 SurfaceEncoder 未 init 时触发 NPE
        session.requestKeyFrame()
      }
    }

    ws.on('message', (data, isBinary) => {
      if (!isBinary) this.handleClientMessage(serial, data)
    })

    ws.on('close', () => {
      const currentSet = this.clientsBySerial.get(serial)
      if (currentSet) {
        currentSet.delete(ws)
        if (currentSet.size === 0) {
          this.clientsBySerial.delete(serial)
          this.sessionManager.getSession(serial)?.releaseActivePointers()
          if (this.sessionManager.isSyncControlEnabled()) {
            for (const s of this.sessionManager.getRunningSessions()) {
              s.releaseActivePointers()
            }
          }
        }
      }
    })
  }

  private handleClientMessage(serial: string, raw: RawData): void {
    const originSession = this.sessionManager.getSession(serial)
    if (!originSession || originSession.getState().status !== 'running' || !Buffer.isBuffer(raw)) return

    let msg: unknown
    try {
      msg = JSON.parse(raw.toString('utf-8'))
    } catch {
      return
    }
    if (!isClientControlMessage(msg)) return

    const targets = this.sessionManager.isSyncControlEnabled()
      ? this.sessionManager.getRunningSessions()
      : [originSession]
    if (targets.length === 0) return

    for (const session of targets) {
      try {
        this.dispatchToSession(session, msg)
      } catch (error) {
        console.error('[MirrorWebSocket] Failed to dispatch control message', error)
      }
    }
  }

  private dispatchToSession(session: DeviceSession, msg: ClientControlMessage): void {
    switch (msg.type) {
      case 'touch':
        session.sendNormalizedTouch({
          action: msg.action,
          pointerId: msg.pointerId !== undefined ? BigInt(msg.pointerId) : undefined,
          xRatio: msg.xRatio,
          yRatio: msg.yRatio
        })
        break
      case 'scroll':
        session.sendNormalizedScroll({
          xRatio: msg.xRatio,
          yRatio: msg.yRatio,
          hScroll: msg.hScroll,
          vScroll: msg.vScroll
        })
        break
      case 'key':
        session.sendKey(msg.action, msg.keycode, msg.repeat ?? 0, msg.metaState ?? 0)
        break
      case 'nav':
        session.sendNavKey(msg.key)
        break
      case 'text':
        session.sendText(msg.text)
        break
      case 'clipboard':
        session.sendClipboard(msg.text, msg.paste ?? true)
        break
      case 'displayPower':
        session.setDisplayPower(msg.on)
        break
      case 'rotate':
        session.rotateDevice()
        break
    }
  }

  private broadcast(serial: string, packet: Buffer): void {
    const clients = this.clientsBySerial.get(serial)
    if (!clients || clients.size === 0) return
    for (const ws of clients) {
      this.safeSend(ws, packet)
    }
  }

  private safeSend(ws: WebSocket, packet: Buffer): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(packet, { binary: true })
    }
  }
}
