import { create } from 'zustand'
import type {
  ActionResult,
  AdbStatus,
  AndroidDevice,
  AvdInfo,
  ColorSchemePreference,
  CreateAvdRequest,
  EmulatorEnvStatus,
  GridCols,
  MirrorState,
  QualityPreset,
  WirelessDiscoveryState
} from '../types/droidwall'

export type ToastTone = 'success' | 'info' | 'warn' | 'error'

export interface ToastItem {
  id: number
  message: string
  tone: ToastTone
  actionLabel?: string
  actionFilePath?: string
}

interface DeviceStoreState {
  adbStatus: AdbStatus
  devices: AndroidDevice[]
  mirrorStates: Record<string, MirrorState>
  quality: QualityPreset
  gridCols: GridCols
  colorScheme: ColorSchemePreference
  sidebarCollapsed: boolean
  focusedSerial: string | null
  syncControlEnabled: boolean
  transferringSerials: Record<string, boolean>
  wirelessState: WirelessDiscoveryState
  emulatorEnv: EmulatorEnvStatus
  avds: AvdInfo[]
  creatingAvd: boolean
  startingAvdNames: Record<string, boolean>
  activeModal: 'none' | 'wireless' | 'emulator'
  emulatorModalTab: 'list' | 'create'
  hudMessage: string
  toast: ToastItem | null

  bootstrap: () => () => void
  setActiveModal: (modal: 'none' | 'wireless' | 'emulator', emuTab?: 'list' | 'create') => void
  setEmulatorModalTab: (tab: 'list' | 'create') => void
  scanWireless: () => Promise<void>
  setWirelessAutoConnect: (enabled: boolean) => Promise<void>
  connectWireless: (address: string) => Promise<boolean>
  disconnectWireless: (address: string) => Promise<void>
  pairWireless: (address: string, code: string) => Promise<boolean>
  switchUsbToWireless: (serial: string) => Promise<void>
  refreshEmulators: (isActive?: () => boolean) => Promise<void>
  createAvd: (req: CreateAvdRequest) => Promise<boolean>
  startAvd: (name: string, headless: boolean) => Promise<void>
  stopAvd: (name: string, runningSerial?: string) => Promise<void>
  wipeAvdData: (name: string) => Promise<void>
  deleteAvd: (name: string, runningSerial?: string) => Promise<void>
  setGridCols: (cols: GridCols) => Promise<void>
  setQuality: (quality: QualityPreset) => Promise<void>
  toggleSyncControl: () => Promise<void>
  toggleColorScheme: () => Promise<void>
  toggleSidebar: () => void
  toggleFocus: (serial: string) => void
  setHudMessage: (msg: string) => void
  showToast: (payload: Omit<ToastItem, 'id'>) => void
  dismissToast: () => void
  pickAdbPath: () => Promise<void>
  refreshAdb: () => Promise<void>
  restartAdbServer: () => Promise<void>
  startMirror: (serial: string) => Promise<void>
  stopMirror: (serial: string) => Promise<void>
  toggleAllMirrors: () => Promise<void>
  takeScreenshot: (serial: string) => Promise<void>
  pickAndDropFiles: (serials?: string[]) => Promise<void>
  dropFilesToDevices: (serials: string[], filePaths: string[]) => Promise<void>
}

export function getFileDropTargets(
  { devices, focusedSerial }: Pick<DeviceStoreState, 'devices' | 'focusedSerial'>,
  serials?: readonly string[]
): string[] {
  const online = new Set(devices.filter((device) => device.state === 'device').map((device) => device.serial))
  const requested = serials ?? (focusedSerial === null ? undefined : [focusedSerial])
  return requested === undefined ? [...online] : [...new Set(requested)].filter((serial) => online.has(serial))
}

function getResolvedColorScheme(): 'light' | 'dark' {
  const meta = document.querySelector('meta[name="color-scheme"]')?.getAttribute('content')
  if (meta === 'light' || meta === 'dark') return meta
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

function applyColorSchemeMeta(pref: ColorSchemePreference): void {
  const meta = document.querySelector('meta[name="color-scheme"]')
  if (!meta) return
  if (pref === 'system') {
    meta.setAttribute('content', 'light dark')
    try {
      localStorage.removeItem('droidwall-color-scheme')
    } catch {}
  } else {
    meta.setAttribute('content', pref)
    try {
      localStorage.setItem('droidwall-color-scheme', pref)
    } catch {}
  }
}

async function loadSnapshot<T>(
  label: string,
  read: () => Promise<T>,
  apply: (value: T) => void,
  isCurrent: () => boolean
): Promise<void> {
  try {
    const value = await read()
    if (isCurrent()) apply(value)
  } catch (error) {
    if (isCurrent()) console.warn(`[device-store] Failed to read ${label}:`, error)
  }
}

function getEmulatorDeviceSignature(devices: AndroidDevice[]): string {
  return devices
    .filter((device) => device.serial.startsWith('emulator-'))
    .map(({ serial, state, transportId, sdkVersion }) => `${serial}:${state}:${transportId ?? ''}:${sdkVersion ?? ''}`)
    .sort()
    .join('\n')
}

let emulatorRefreshGeneration = 0
const pendingMirrorStarts = new Map<string, { latestEvent?: MirrorState }>()

export const useDeviceStore = create<DeviceStoreState>((set, get) => ({
  adbStatus: {
    found: false,
    path: null,
    version: null,
    source: 'none',
    serverRunning: false
  },
  devices: [],
  mirrorStates: {},
  quality: '720p',
  gridCols: 3,
  colorScheme: 'system',
  sidebarCollapsed: false,
  focusedSerial: null,
  syncControlEnabled: false,
  transferringSerials: {},
  wirelessState: {
    supported: false,
    scanning: false,
    autoConnect: true,
    services: []
  },
  emulatorEnv: {
    sdkRoot: null,
    emulatorPath: null,
    avdmanagerPath: null,
    systemImages: [],
    totalAvdBytes: 0
  },
  avds: [],
  creatingAvd: false,
  startingAvdNames: {},
  activeModal: 'none',
  emulatorModalTab: 'list',
  hudMessage: 'DroidWall 已就绪，连接 Android 真机后即可一键投屏控制。',
  toast: null,

  bootstrap: () => {
    const api = window.droidWall
    const { hudMessage: initialHud, mirrorStates: initialMirrors } = get()
    let active = true
    const isActive = () => active
    let sawDeviceUpdate = false
    let sawAdbUpdate = false
    let sawWirelessUpdate = false
    let emulatorRefreshQueued = false

    const queueEmulatorRefresh = (): void => {
      if (emulatorRefreshQueued) return
      emulatorRefreshQueued = true
      queueMicrotask(() => {
        emulatorRefreshQueued = false
        if (active) void get().refreshEmulators(isActive)
      })
    }

    const updateDevices = (devices: AndroidDevice[]): void => {
      set(({ focusedSerial }) => ({
        devices,
        focusedSerial: devices.some((device) => device.serial === focusedSerial) ? focusedSerial : null
      }))
    }

    const unsubDevices = api.onDevicesUpdated((devices) => {
      if (!active) return
      sawDeviceUpdate = true
      const emulatorsChanged = getEmulatorDeviceSignature(get().devices) !== getEmulatorDeviceSignature(devices)
      updateDevices(devices)
      if (emulatorsChanged) queueEmulatorRefresh()
    })
    const unsubMirror = api.onMirrorState((state) => {
      if (!active) return
      const pending = pendingMirrorStarts.get(state.serial)
      if (pending) pending.latestEvent = state
      set(({ mirrorStates }) => ({ mirrorStates: { ...mirrorStates, [state.serial]: state } }))
    })
    const unsubAdb = api.onAdbStatus((adbStatus) => {
      if (!active) return
      sawAdbUpdate = true
      const adbPathChanged = get().adbStatus.path !== adbStatus.path
      set({ adbStatus })
      if (adbPathChanged) queueEmulatorRefresh()
    })
    const unsubWireless = api.onWirelessUpdated((wirelessState) => {
      if (!active) return
      sawWirelessUpdate = true
      set({ wirelessState })
    })

    queueMicrotask(() => {
      if (!active) return
      void loadSnapshot('config', () => api.getConfig(), ({ quality, gridCols, colorScheme }) => {
        applyColorSchemeMeta(colorScheme)
        set({ quality, gridCols, colorScheme })
      }, isActive)
      const readAdb = loadSnapshot('ADB status', () => api.getAdbStatus(), (adbStatus) => {
        if (!sawAdbUpdate) set({ adbStatus })
      }, isActive)
      const readDevices = loadSnapshot('devices', () => api.listDevices(), (devices) => {
        if (!sawDeviceUpdate) updateDevices(devices)
      }, isActive)
      void loadSnapshot('mirror sessions', () => api.getMirrorStates(), (states) => {
        const sessions = new Map(states.map((state) => [state.serial, state]))
        for (const [serial, state] of Object.entries(get().mirrorStates)) {
          if (state !== initialMirrors[serial]) sessions.set(serial, state)
        }
        set({ mirrorStates: Object.fromEntries(sessions) })
      }, isActive)
      void loadSnapshot('group control state', () => api.getSyncControl(), (syncControlEnabled) => {
        set({ syncControlEnabled })
      }, isActive)
      void loadSnapshot('wireless state', () => api.getWirelessState(), (wirelessState) => {
        if (!sawWirelessUpdate) set({ wirelessState })
      }, isActive)

      void Promise.all([readAdb, readDevices]).then(() => {
        const { adbStatus, devices, hudMessage } = get()
        if (!active || hudMessage !== initialHud) return
        set({
          hudMessage: adbStatus.found
            ? `ADB 已接入 (${adbStatus.version || 'ready'})，发现 ${devices.length} 台设备`
            : adbStatus.error || '未找到 adb，请在左下角手动指定路径'
        })
      })
    })
    queueEmulatorRefresh()

    return () => {
      active = false
      unsubDevices()
      unsubMirror()
      unsubAdb()
      unsubWireless()
    }
  },

  setGridCols: async (cols) => {
    set({ gridCols: cols, focusedSerial: null, hudMessage: `网格布局已切换为 ${cols} 列` })
    await window.droidWall.updateConfig({ gridCols: cols })
  },

  setQuality: async (quality) => {
    set({ quality, hudMessage: `正在切换画质预设至 ${quality}...` })
    await window.droidWall.setQuality(quality)
    set({ hudMessage: `画质预设已切换为 ${quality}` })
  },

  toggleSyncControl: async () => {
    const next = !get().syncControlEnabled
    const confirmed = await window.droidWall.setSyncControl(next)
    const msg = confirmed
      ? '已开启一控多群控同步：任意投屏设备操作将同步到全部运行中设备'
      : '已关闭群控同步，恢复单机独立控制'
    set({
      syncControlEnabled: confirmed,
      hudMessage: msg,
      toast: {
        id: Date.now() + Math.random(),
        message: confirmed ? '已开启群控同步' : '已关闭群控同步',
        tone: confirmed ? 'info' : 'success'
      }
    })
  },

  toggleColorScheme: async () => {
    const current = getResolvedColorScheme()
    const target: 'light' | 'dark' = current === 'dark' ? 'light' : 'dark'
    const system: 'light' | 'dark' = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    const pref: ColorSchemePreference = target === system ? 'system' : target

    applyColorSchemeMeta(pref)
    set({
      colorScheme: pref,
      hudMessage: target === 'dark' ? '已切换至深色液态玻璃外观' : '已切换至浅色液态玻璃外观'
    })
    await window.droidWall.updateConfig({ colorScheme: pref })
  },

  toggleSidebar: () => {
    set((s) => ({
      sidebarCollapsed: !s.sidebarCollapsed,
      hudMessage: !s.sidebarCollapsed ? '已收起设备侧边栏' : '已展开设备侧边栏'
    }))
  },

  toggleFocus: (serial) => {
    set((s) => {
      const next = s.focusedSerial === serial ? null : serial
      return {
        focusedSerial: next,
        hudMessage: next ? `已进入 ${serial} 专注放大视图` : '已恢复多屏网格视图'
      }
    })
  },

  setHudMessage: (msg) => set({ hudMessage: msg }),

  showToast: (payload) =>
    set({
      toast: { ...payload, id: Date.now() + Math.random() },
      hudMessage: payload.message
    }),

  dismissToast: () => set({ toast: null }),

  pickAdbPath: async () => {
    const next = await window.droidWall.pickAdbPath()
    const msg = next.found
      ? `已定位本机 ADB: ${next.path}`
      : next.error || '所选文件不是有效的 adb 可执行程序'
    set({
      adbStatus: next,
      hudMessage: msg,
      toast: {
        id: Date.now() + Math.random(),
        message: msg,
        tone: next.found ? 'info' : 'error'
      }
    })
  },

  refreshAdb: async () => {
    const next = await window.droidWall.refreshAdb()
    const msg = next.found
      ? `ADB 服务正常 · 127.0.0.1:5037 (v${next.version || 'ready'})`
      : next.error || '未检测到 ADB'
    set({
      adbStatus: next,
      hudMessage: msg,
      toast: {
        id: Date.now() + Math.random(),
        message: msg,
        tone: next.found ? 'success' : 'error'
      }
    })
  },

  restartAdbServer: async () => {
    set({ hudMessage: '正在重启 ADB 后台守护进程...' })
    const res = await window.droidWall.restartAdbServer()
    notifyActionResult(set, res)
    if (res.ok) {
      setTimeout(() => void get().scanWireless(), 600)
    }
  },

  startMirror: async (serial) => {
    const request: { latestEvent?: MirrorState } = {}
    pendingMirrorStarts.set(serial, request)
    const startingMessage = `正在启动 ${serial} 投屏会话...`
    set({ hudMessage: startingMessage })

    try {
      const reply = await window.droidWall.startMirror(serial)
      if (pendingMirrorStarts.get(serial) !== request) return

      const latest = request.latestEvent ?? reply
      if (!request.latestEvent) {
        set(({ mirrorStates }) => ({ mirrorStates: { ...mirrorStates, [serial]: reply } }))
      }
      if (get().hudMessage !== startingMessage) return

      if (reply.status === 'running' && latest.status === 'running') {
        set({ hudMessage: `${serial} 投屏已连接` })
      } else if (latest.status === 'error') {
        get().showToast({ message: latest.error ? `投屏失败: ${latest.error}` : '投屏启动失败', tone: 'error' })
      } else if (latest.status === 'idle' || latest.status === 'stopping') {
        set({ hudMessage: `已取消 ${serial} 投屏启动` })
      }
    } catch (error) {
      const { hudMessage, showToast } = get()
      if (pendingMirrorStarts.get(serial) !== request || request.latestEvent || hudMessage !== startingMessage) {
        return
      }
      showToast({ message: `投屏启动失败: ${error instanceof Error ? error.message : String(error)}`, tone: 'error' })
    } finally {
      if (pendingMirrorStarts.get(serial) === request) pendingMirrorStarts.delete(serial)
    }
  },

  stopMirror: async (serial) => {
    pendingMirrorStarts.delete(serial)
    await window.droidWall.stopMirror(serial)
    set({ hudMessage: `已断开 ${serial} 投屏会话` })
  },

  toggleAllMirrors: async () => {
    const { devices, mirrorStates } = get()
    const online = devices.filter((d) => d.state === 'device')
    if (online.length === 0) {
      const msg = '当前没有处于可投屏状态的在线真机'
      set({
        hudMessage: msg,
        toast: { id: Date.now() + Math.random(), message: msg, tone: 'warn' }
      })
      return
    }
    const anyActive = online.some((d) => {
      const st = mirrorStates[d.serial]?.status
      return st === 'running' || st === 'starting'
    })
    if (anyActive) {
      set({ hudMessage: '正在停止全部投屏会话...' })
      await window.droidWall.stopAllMirrors()
      set({ hudMessage: '已断开全部真机投屏' })
    } else {
      set({ hudMessage: `正在并发启动 ${online.length} 台真机投屏...` })
      await window.droidWall.startAllMirrors()
      set({ hudMessage: `已向 ${online.length} 台真机发起投屏` })
    }
  },

  takeScreenshot: async (serial) => {
    const res = await window.droidWall.takeScreenshot(serial)
    if (res.ok && res.filePath) {
      const shortPath = res.filePath.replace(/^\/Users\/[^/]+/, '~')
      const msg = `已保存截图 · ${shortPath}`
      set({
        hudMessage: msg,
        toast: {
          id: Date.now() + Math.random(),
          message: msg,
          tone: 'success',
          actionLabel: '在 Finder 中显示',
          actionFilePath: res.filePath
        }
      })
    } else {
      const msg = `截图失败: ${res.error || '未知错误'}`
      set({
        hudMessage: msg,
        toast: {
          id: Date.now() + Math.random(),
          message: msg,
          tone: 'error'
        }
      })
    }
  },

  pickAndDropFiles: async (serials) => {
    const state = get()
    const targets = getFileDropTargets(state, serials)

    if (targets.length === 0) {
      state.showToast({ message: '当前没有可接收文件的目标设备', tone: 'warn' })
      return
    }

    const filePaths = await window.droidWall.pickFilesToDrop()
    if (filePaths.length > 0) {
      await state.dropFilesToDevices(targets, filePaths)
    }
  },

  dropFilesToDevices: async (serials, filePaths) => {
    if (serials.length === 0 || filePaths.length === 0) return

    const state = get()
    const targets = getFileDropTargets(state, serials)
    if (targets.length === 0) {
      state.showToast({ message: '目标设备已不在线，文件未分发', tone: 'warn' })
      return
    }

    set((s) => {
      const next = { ...s.transferringSerials }
      for (const serial of targets) next[serial] = true
      return {
        transferringSerials: next,
        hudMessage: `正在向 ${targets.length} 台设备处理 ${filePaths.length} 个文件...`
      }
    })

    try {
      const res = await window.droidWall.dropFiles(targets, filePaths)
      const okCount = res.results.filter((r) => r.ok).length
      const failCount = res.results.length - okCount

      let msg = res.error || ''
      let tone: ToastTone = 'error'

      if (res.results.length > 0) {
        if (failCount === 0) {
          const allApk = res.results.every((r) => r.kind === 'apk')
          const allFile = res.results.every((r) => r.kind === 'file')
          const verb = allApk ? '安装完成' : allFile ? '已推送至 /sdcard/Download' : '分发完成'
          msg = `${verb}（共 ${okCount} 项）`
          tone = 'success'
        } else if (okCount > 0) {
          const firstErr = res.results.find((r) => !r.ok)?.error
          msg = `部分完成：${okCount} 成功，${failCount} 失败${firstErr ? ` (${firstErr})` : ''}`
          tone = 'warn'
        } else {
          const firstErr = res.results[0]?.error || '执行失败'
          msg = `操作失败：${firstErr}`
          tone = 'error'
        }
      }

      set({
        hudMessage: msg,
        toast: {
          id: Date.now() + Math.random(),
          message: msg,
          tone
        }
      })
    } finally {
      set((s) => {
        const next = { ...s.transferringSerials }
        for (const serial of targets) delete next[serial]
        return { transferringSerials: next }
      })
    }
  },

  setActiveModal: (modal, emuTab) => {
    set((s) => ({
      activeModal: modal,
      emulatorModalTab: emuTab ?? s.emulatorModalTab
    }))
    if (modal === 'wireless') {
      void get().scanWireless()
    } else if (modal === 'emulator') {
      void get().refreshEmulators()
    }
  },

  setEmulatorModalTab: (tab) => set({ emulatorModalTab: tab }),

  scanWireless: async () => {
    const next = await window.droidWall.scanWireless()
    set({ wirelessState: next })
  },

  setWirelessAutoConnect: async (enabled) => {
    const next = await window.droidWall.setWirelessAutoConnect(enabled)
    set({ wirelessState: next })
  },

  connectWireless: async (address) => {
    const res = await window.droidWall.connectWireless(address)
    notifyActionResult(set, res)
    if (res.ok) void get().scanWireless()
    return res.ok
  },

  disconnectWireless: async (address) => {
    const res = await window.droidWall.disconnectWireless(address)
    notifyActionResult(set, res)
    if (res.ok) void get().scanWireless()
  },

  pairWireless: async (address, code) => {
    const res = await window.droidWall.pairWireless(address, code)
    notifyActionResult(set, res)
    if (res.ok) void get().scanWireless()
    return res.ok
  },

  switchUsbToWireless: async (serial) => {
    set({ hudMessage: `正在将 ${serial} 切换为无线连接...` })
    const res = await window.droidWall.switchUsbToWireless(serial)
    notifyActionResult(set, res)
    if (res.ok) void get().scanWireless()
  },

  refreshEmulators: async (isActive) => {
    const api = window.droidWall
    const generation = ++emulatorRefreshGeneration
    const isCurrent = () => generation === emulatorRefreshGeneration && (isActive?.() ?? true)
    const reads = []
    if (typeof api.getEmulatorEnv === 'function') {
      reads.push(loadSnapshot('emulator environment', () => api.getEmulatorEnv(), (emulatorEnv) => {
        set({ emulatorEnv })
      }, isCurrent))
    }
    if (typeof api.listAvds === 'function') {
      reads.push(loadSnapshot('AVDs', () => api.listAvds(), (avds) => {
        set(({ startingAvdNames }) => {
          const nextStarting = { ...startingAvdNames }
          for (const avd of avds) {
            if (avd.status === 'running') delete nextStarting[avd.name]
          }
          return { avds, startingAvdNames: nextStarting }
        })
      }, isCurrent))
    }
    await Promise.all(reads)
  },

  createAvd: async (req) => {
    const cleanName = req.name.trim()
    set((s) => ({
      creatingAvd: true,
      hudMessage: `正在创建模拟器 ${cleanName}...`,
      ...(req.startAfterCreate ? { startingAvdNames: { ...s.startingAvdNames, [cleanName]: true } } : {})
    }))
    try {
      const res = await window.droidWall.createAvd(req)
      notifyActionResult(set, res)
      await get().refreshEmulators()
      if (!res.ok || !req.startAfterCreate) {
        set((s) => {
          const next = { ...s.startingAvdNames }
          delete next[cleanName]
          return { startingAvdNames: next }
        })
      } else {
        setTimeout(() => {
          set((s) => {
            const next = { ...s.startingAvdNames }
            delete next[cleanName]
            return { startingAvdNames: next }
          })
          void get().refreshEmulators()
        }, 25000)
      }
      return res.ok
    } finally {
      set({ creatingAvd: false })
    }
  },

  startAvd: async (name, headless) => {
    set((s) => ({
      startingAvdNames: { ...s.startingAvdNames, [name]: true },
      hudMessage: `正在启动模拟器 ${name}...`
    }))
    const res = await window.droidWall.startAvd(name, headless)
    notifyActionResult(set, res)
    if (!res.ok) {
      set((s) => {
        const next = { ...s.startingAvdNames }
        delete next[name]
        return { startingAvdNames: next }
      })
      return
    }
    setTimeout(() => void get().refreshEmulators(), 2000)
    setTimeout(() => void get().refreshEmulators(), 6000)
    setTimeout(() => {
      set((s) => {
        const next = { ...s.startingAvdNames }
        delete next[name]
        return { startingAvdNames: next }
      })
      void get().refreshEmulators()
    }, 25000)
  },

  stopAvd: async (name, runningSerial) => {
    const res = await window.droidWall.stopAvd(name, runningSerial)
    notifyActionResult(set, res)
    setTimeout(() => void get().refreshEmulators(), 1000)
  },

  wipeAvdData: async (name) => {
    const res = await window.droidWall.wipeAvdData(name)
    notifyActionResult(set, res)
    await get().refreshEmulators()
  },

  deleteAvd: async (name, runningSerial) => {
    const res = await window.droidWall.deleteAvd(name, runningSerial)
    notifyActionResult(set, res)
    await get().refreshEmulators()
  }
}))

function notifyActionResult(
  set: (partial: Partial<DeviceStoreState>) => void,
  res: ActionResult
): void {
  const msg = res.ok ? res.message || '操作成功' : res.error || '操作失败'
  set({
    hudMessage: msg,
    toast: {
      id: Date.now() + Math.random(),
      message: msg,
      tone: res.ok ? 'success' : 'error'
    }
  })
}
