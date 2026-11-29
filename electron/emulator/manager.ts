import { execFile, spawn, type ChildProcess } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { setTimeout as delay } from 'timers/promises'
import { promisify } from 'util'
import type {
  ActionResult,
  AndroidDevice,
  AvdInfo,
  CreateAvdRequest,
  DeviceTemplateId,
  EmulatorEnvStatus,
  EmulatorSystemImage
} from '../types'
import { execAdb } from '../adb/executor'

const execFileAsync = promisify(execFile)
const AVD_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/

const TEMPLATE_SPECS: Record<DeviceTemplateId, { width: number; height: number; density: number }> = {
  pixel_7: { width: 1080, height: 2400, density: 420 },
  phone_1080: { width: 1080, height: 1920, density: 420 },
  tablet: { width: 1600, height: 2560, density: 320 }
}

function getAvdHome(): string {
  return path.resolve(process.env.ANDROID_AVD_HOME || path.join(os.homedir(), '.android', 'avd'))
}

function statSdkPath(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath, { throwIfNoEntry: false })
  } catch {
    return undefined
  }
}

function resolveSdkRoot(adbPath: string | null): string | null {
  const candidates = new Set<string>()
  if (adbPath) {
    candidates.add(path.resolve(path.dirname(adbPath), '..'))
    try {
      candidates.add(path.resolve(path.dirname(fs.realpathSync(adbPath)), '..'))
    } catch {
      // 外部 adb 安装失效时，仍可从环境变量和默认位置查找 SDK。
    }
  }
  for (const dir of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, path.join(os.homedir(), 'Library', 'Android', 'sdk')]) {
    if (dir) candidates.add(path.resolve(dir))
  }

  let partialSdk: string | null = null
  for (const dir of candidates) {
    if (!statSdkPath(dir)?.isDirectory()) continue
    const hasAvdTools = findEmulatorBinary(dir) || findAvdManager(dir)
    if (hasAvdTools || statSdkPath(path.join(dir, 'system-images'))?.isDirectory()) return dir

    // 独立安装的 platform-tools 也包含 adb，优先使用有模拟器组件的 SDK。
    if (!partialSdk && ['platform-tools', 'platforms', 'build-tools', 'cmdline-tools'].some((name) =>
      statSdkPath(path.join(dir, name))?.isDirectory()
    )) {
      partialSdk = dir
    }
  }
  return partialSdk
}

function findAvdManager(sdkRoot: string | null): string | null {
  if (!sdkRoot) return null
  const candidates: string[] = []
  const cmdlineDir = path.join(sdkRoot, 'cmdline-tools')
  if (statSdkPath(cmdlineDir)?.isDirectory()) {
    try {
      for (const sub of fs.readdirSync(cmdlineDir)) {
        candidates.push(path.join(cmdlineDir, sub, 'bin', 'avdmanager'))
      }
    } catch {
      // 工具目录不可读时仍尝试旧版 SDK 的位置。
    }
  }
  candidates.push(path.join(sdkRoot, 'tools', 'bin', 'avdmanager'))

  for (const p of candidates) {
    if (statSdkPath(p)?.isFile()) return p
  }
  return null
}

function findEmulatorBinary(sdkRoot: string | null): string | null {
  if (!sdkRoot) return null
  const p = path.join(sdkRoot, 'emulator', 'emulator')
  return statSdkPath(p)?.isFile() ? p : null
}

function scanSystemImages(sdkRoot: string | null): EmulatorSystemImage[] {
  if (!sdkRoot) return []
  const sysRoot = path.join(sdkRoot, 'system-images')
  if (!statSdkPath(sysRoot)?.isDirectory()) return []

  const images: EmulatorSystemImage[] = []
  for (const apiDir of fs.readdirSync(sysRoot)) {
    const apiMatch = apiDir.match(/^android-(\d+)$/)
    if (!apiMatch) continue
    const apiLevel = Number(apiMatch[1])
    const apiPath = path.join(sysRoot, apiDir)
    if (!fs.statSync(apiPath).isDirectory()) continue

    for (const tag of fs.readdirSync(apiPath)) {
      const tagPath = path.join(apiPath, tag)
      if (!fs.statSync(tagPath).isDirectory()) continue

      for (const abi of fs.readdirSync(tagPath)) {
        const abiPath = path.join(tagPath, abi)
        if (!fs.statSync(abiPath).isDirectory()) continue
        const hasSystemImg =
          fs.existsSync(path.join(abiPath, 'system.img')) || fs.existsSync(path.join(abiPath, 'userdata.img'))
        if (!hasSystemImg) continue

        const id = `system-images;${apiDir};${tag};${abi}`
        images.push({
          id,
          apiLevel,
          tag,
          abi,
          label: `API ${apiLevel} · ${tag} · ${abi}`
        })
      }
    }
  }

  const hostIsArm = process.arch === 'arm64'
  const abiScore = (abi: string): number => {
    if (hostIsArm) {
      if (abi === 'arm64-v8a') return 0
      return 2
    }
    if (abi === 'x86_64') return 0
    if (abi === 'x86') return 1
    return 2
  }

  return images.sort((a, b) => {
    const scoreDiff = abiScore(a.abi) - abiScore(b.abi)
    if (scoreDiff !== 0) return scoreDiff
    return b.apiLevel - a.apiLevel
  })
}

function getDirSizeBytes(targetPath: string): number {
  if (!fs.existsSync(targetPath)) return 0
  let total = 0
  const stack = [targetPath]
  while (stack.length > 0) {
    const cur = stack.pop()!
    let st: fs.Stats
    try {
      st = fs.lstatSync(cur)
    } catch {
      continue
    }
    if (st.isDirectory()) {
      try {
        for (const entry of fs.readdirSync(cur)) {
          stack.push(path.join(cur, entry))
        }
      } catch {
        // ignore unreadable entries
      }
    } else if (st.isFile()) {
      total += st.size
    }
  }
  return total
}

function parseIniKeyValues(filePath: string): Record<string, string> {
  const map: Record<string, string> = {}
  if (!fs.existsSync(filePath)) return map
  const lines = fs.readFileSync(filePath, 'utf-8').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const idx = trimmed.indexOf('=')
    if (idx === -1) continue
    map[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim()
  }
  return map
}

function writeNewIni(filePath: string, values: Record<string, string>): void {
  const lines = Object.entries(values).map(([key, value]) => `${key}=${value}`)
  fs.writeFileSync(filePath, `${lines.join('\n')}\n`, { encoding: 'utf-8', flag: 'wx' })
}

function relativeAvdDirectory(avdHome: string, ini: Record<string, string>): string | undefined {
  const relativePath = ini['path.rel']
  if (relativePath) return path.resolve(avdHome, '..', relativePath)
}

function getAvdDirectory(avdHome: string, name: string, ini: Record<string, string>): string {
  if (ini.path && fs.existsSync(ini.path)) return ini.path
  const relativeDir = relativeAvdDirectory(avdHome, ini)
  if (relativeDir && fs.existsSync(relativeDir)) {
    return relativeDir
  }
  return ini.path || path.join(avdHome, `${name}.avd`)
}

function getAvdLocation(name: string): { iniFile: string; avdDir: string; dirStat: fs.Stats } {
  const avdHome = getAvdHome()
  const iniFile = path.join(avdHome, `${name}.ini`)
  if (!fs.lstatSync(iniFile, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`未找到模拟器配置文件 ${name}.ini`)
  }
  const ini = parseIniKeyValues(iniFile)
  const avdDir = getAvdDirectory(avdHome, name, ini)
  const dirStat = fs.lstatSync(avdDir, { throwIfNoEntry: false })
  if (
    !path.isAbsolute(avdDir) || !dirStat?.isDirectory() ||
    !fs.lstatSync(path.join(avdDir, 'config.ini'), { throwIfNoEntry: false })?.isFile()
  ) {
    throw new Error(`无法确认 ${name} 的模拟器数据目录`)
  }
  const registeredDir = fs.realpathSync(avdDir)
  const relativeDir = relativeAvdDirectory(avdHome, ini)
  if (relativeDir && fs.existsSync(relativeDir) && fs.realpathSync(relativeDir) !== registeredDir) {
    throw new Error(`模拟器 ${name} 的配置指向了不同的数据目录`)
  }
  const avdId = parseIniKeyValues(path.join(registeredDir, 'config.ini')).AvdId
  if (avdId ? avdId !== name : path.basename(registeredDir) !== `${name}.avd`) {
    throw new Error(`数据目录与模拟器 ${name} 的名称不匹配`)
  }
  return { iniFile, avdDir: registeredDir, dirStat }
}

function hasLivePidLock(lockPath: string): boolean {
  const stat = fs.lstatSync(lockPath, { throwIfNoEntry: false })
  if (!stat) return false
  if (!stat.isFile() || stat.size > 64) return true
  let value: string
  try {
    value = fs.readFileSync(lockPath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
  const pid = Number(/^\d+(?=\0|\s|$)/.exec(value)?.[0])
  if (!Number.isInteger(pid) || pid <= 0 || pid > 0x7fffffff) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function getMacSystemHttpProxy(): Promise<{ host: string; port: number } | null> {
  if (process.platform !== 'darwin') return null
  try {
    const { stdout } = await execFileAsync('scutil', ['--proxy'], { timeout: 3000 })
    const enabled = /HTTPEnable\s*:\s*1\b/.test(stdout)
    const hostMatch = stdout.match(/HTTPProxy\s*:\s*(\S+)/)
    const portMatch = stdout.match(/HTTPPort\s*:\s*(\d+)/)
    if (!enabled || !hostMatch || !portMatch) return null
    const port = Number(portMatch[1])
    if (!Number.isFinite(port) || port <= 0) return null
    return { host: hostMatch[1], port }
  } catch {
    return null
  }
}

export class EmulatorManager {
  private adbPath: string | null = null
  private spawnedProcs = new Map<string, ChildProcess>()
  private activeOperations = new Set<string>()
  private configuredNetworkSerials = new Set<string>()

  setAdbPath(adbPath: string | null): void {
    this.adbPath = adbPath
  }

  /**
   * 模拟器开机就绪后关闭系统默认的 Google Captive Portal 检测，
   * 并自动同步宿主机 macOS 系统 HTTP 代理（127.0.0.1 -> 10.0.2.2）。
   */
  async ensureNetworkReady(serial: string): Promise<void> {
    if (!this.adbPath || !serial.startsWith('emulator-') || this.configuredNetworkSerials.has(serial)) {
      return
    }
    this.configuredNetworkSerials.add(serial)
    try {
      const proxy = await getMacSystemHttpProxy()
      const proxyCmd = proxy
        ? `settings put global http_proxy ${proxy.host === '127.0.0.1' || proxy.host === 'localhost' ? '10.0.2.2' : proxy.host}:${proxy.port};`
        : ''

      const { stdout } = await execAdb(this.adbPath, ['-s', serial, 'shell', 'settings get global captive_portal_mode'], 4000)
      if (stdout.trim() === '0') {
        if (proxyCmd) {
          await execAdb(this.adbPath, ['-s', serial, 'shell', proxyCmd], 4000)
        }
        return
      }
      await execAdb(
        this.adbPath,
        ['-s', serial, 'shell', `${proxyCmd} settings put global captive_portal_mode 0; svc wifi disable; sleep 1; svc wifi enable`],
        8000
      )
    } catch {
      this.configuredNetworkSerials.delete(serial)
    }
  }

  clearNetworkReady(serial: string): void {
    this.configuredNetworkSerials.delete(serial)
  }

  getEnvStatus(): EmulatorEnvStatus {
    const sdkRoot = resolveSdkRoot(this.adbPath)
    const emulatorPath = findEmulatorBinary(sdkRoot)
    const avdmanagerPath = findAvdManager(sdkRoot)
    const systemImages = scanSystemImages(sdkRoot)

    const avdHome = getAvdHome()
    let totalAvdBytes = 0
    if (fs.existsSync(avdHome)) {
      for (const entry of fs.readdirSync(avdHome)) {
        if (entry.endsWith('.avd')) {
          totalAvdBytes += getDirSizeBytes(path.join(avdHome, entry))
        }
      }
    }

    return { sdkRoot, emulatorPath, avdmanagerPath, systemImages, totalAvdBytes }
  }

  async listAvds(devices: AndroidDevice[]): Promise<AvdInfo[]> {
    const avdHome = getAvdHome()
    if (!fs.existsSync(avdHome)) return []

    const runningMap = new Map<string, string>()
    if (this.adbPath) {
      const emuSerials = devices.filter((d) => d.serial.startsWith('emulator-')).map((d) => d.serial)
      await Promise.all(
        emuSerials.map(async (serial) => {
          try {
            const { stdout } = await execAdb(this.adbPath!, ['-s', serial, 'emu', 'avd', 'name'], 3000)
            const avdName = stdout.split(/\r?\n/)[0]?.trim()
            if (avdName) runningMap.set(avdName, serial)
          } catch {
            // 模拟器尚在启动或不可查询
          }
        })
      )
    }

    const entries = fs.readdirSync(avdHome).filter((f) => f.endsWith('.ini'))
    const list: AvdInfo[] = []

    for (const iniFile of entries) {
      const name = iniFile.slice(0, -4)
      const iniMap = parseIniKeyValues(path.join(avdHome, iniFile))
      const avdDir = getAvdDirectory(avdHome, name, iniMap)
      if (!fs.existsSync(avdDir)) continue

      const cfg = parseIniKeyValues(path.join(avdDir, 'config.ini'))
      const sysDir = cfg['image.sysdir.1'] || ''
      const apiMatch = sysDir.match(/android-(\d+)/)
      const target = iniMap.target || (apiMatch ? `Android API ${apiMatch[1]}` : 'Android AVD')
      const abi = cfg['abi.type'] || 'x86_64'
      const w = cfg['hw.lcd.width'] || '1080'
      const h = cfg['hw.lcd.height'] || '2400'
      const dpi = cfg['hw.lcd.density'] ? ` · ${cfg['hw.lcd.density']}dpi` : ''

      const runningSerial = runningMap.get(name)
      const sizeBytes = getDirSizeBytes(avdDir) + (fs.existsSync(path.join(avdHome, iniFile)) ? fs.statSync(path.join(avdHome, iniFile)).size : 0)

      list.push({
        name,
        target,
        abi,
        resolution: `${w}×${h}${dpi}`,
        path: avdDir,
        sizeBytes,
        runningSerial,
        status: runningSerial ? 'running' : 'stopped'
      })
    }

    return list.sort((a, b) => a.name.localeCompare(b.name))
  }

  async createAvd(req: CreateAvdRequest): Promise<ActionResult> {
    const cleanName = req.name.trim()
    if (!AVD_NAME_PATTERN.test(cleanName)) {
      return { ok: false, error: '名称仅支持英文字母、数字、点、下划线和连字符' }
    }

    const avdHome = getAvdHome()
    const avdDir = path.join(avdHome, `${cleanName}.avd`)
    const iniPath = path.join(avdHome, `${cleanName}.ini`)
    let createdDir = false
    let published = false
    try {
      const env = this.getEnvStatus()
      if (!env.sdkRoot) throw new Error('未检测到 Android SDK 目录')
      if (!env.systemImages.some((image) => image.id === req.systemImageId)) {
        throw new Error('请选择已安装的系统镜像')
      }
      const [, apiDir, tag, abi] = req.systemImageId.split(';')
      const imageDir = path.join(env.sdkRoot, 'system-images', apiDir, tag, abi)

      fs.mkdirSync(avdHome, { recursive: true })
      if (fs.lstatSync(iniPath, { throwIfNoEntry: false })) {
        return { ok: false, error: `已存在名称为 ${cleanName} 的模拟器或配置` }
      }
      fs.mkdirSync(avdDir)
      createdDir = true

      // 若系统镜像包含初始 userdata.img，则拷贝一份到 AVD 目录
      const srcUserdata = path.join(imageDir, 'userdata.img')
      if (fs.existsSync(srcUserdata)) {
        fs.copyFileSync(srcUserdata, path.join(avdDir, 'userdata.img'), fs.constants.COPYFILE_EXCL)
      }

      const spec = TEMPLATE_SPECS[req.deviceTemplate] ?? TEMPLATE_SPECS.pixel_7
      const cpuArch = abi === 'arm64-v8a' ? 'arm64' : abi === 'armeabi-v7a' ? 'arm' : abi
      const tagDisplay =
        tag === 'google_apis_playstore' ? 'Google Play' : tag === 'google_apis' ? 'Google APIs' : 'Default'
      const configPath = path.join(avdDir, 'config.ini')

      writeNewIni(configPath, {
        AvdId: cleanName,
        'PlayStore.enabled': tag === 'google_apis_playstore' ? 'true' : 'false',
        'abi.type': abi,
        'avd.ini.displayname': cleanName,
        'avd.ini.encoding': 'UTF-8',
        'disk.dataPartition.size': `${req.dataPartitionGb}G`,
        'hw.accelerometer': 'yes',
        'hw.audioInput': 'yes',
        'hw.battery': 'yes',
        'hw.camera.back': 'virtualscene',
        'hw.camera.front': 'emulated',
        'hw.cpu.arch': cpuArch,
        'hw.cpu.ncore': '4',
        'hw.device.name': req.deviceTemplate,
        'hw.gps': 'yes',
        'hw.gpu.enabled': 'yes',
        'hw.gpu.mode': 'auto',
        'hw.initialOrientation': 'Portrait',
        'hw.keyboard': 'yes',
        'hw.lcd.density': String(spec.density),
        'hw.lcd.height': String(spec.height),
        'hw.lcd.width': String(spec.width),
        'hw.mainKeys': 'no',
        'hw.ramSize': String(req.ramMb),
        'hw.sdCard': 'yes',
        'hw.sensors.orientation': 'yes',
        'hw.sensors.proximity': 'yes',
        'image.sysdir.1': `system-images/${apiDir}/${tag}/${abi}/`,
        'tag.display': tagDisplay,
        'tag.id': tag,
        'vm.heapSize': '256'
      })

      const pendingIni = path.join(avdDir, '.droidwall-create.ini')
      writeNewIni(pendingIni, {
        'avd.ini.encoding': 'UTF-8',
        path: avdDir,
        'path.rel': path.relative(path.dirname(avdHome), avdDir),
        target: apiDir
      })
      // 将完整的描述文件独占发布，直到数据目录就绪之前 SDK 看不到新 AVD。
      fs.linkSync(pendingIni, iniPath)
      published = true
      fs.unlinkSync(pendingIni)
    } catch (err) {
      const cause = err as NodeJS.ErrnoException
      if (published) {
        return { ok: true, message: `已创建 ${cleanName}，临时描述文件清理失败：${cause.message}` }
      }
      if (createdDir) {
        try {
          fs.rmSync(avdDir, { recursive: true, force: true })
        } catch (cleanupError) {
          return { ok: false, error: `${cause.message}，清理未完成的模拟器目录失败：${String(cleanupError)}` }
        }
      }
      const error = cause.code === 'EEXIST' ? `已存在名称为 ${cleanName} 的模拟器或配置` : cause.message
      return { ok: false, error }
    }

    if (req.startAfterCreate) {
      const startRes = await this.startAvd(cleanName, req.headless)
      if (!startRes.ok) {
        return { ok: true, message: `已创建 ${cleanName}，但启动失败：${startRes.error}` }
      }
    }
    return { ok: true, message: `模拟器 ${cleanName} 创建成功` }
  }

  async startAvd(name: string, headless: boolean): Promise<ActionResult> {
    return this.withAvdOperation(name, () => this.launchAvd(name, headless))
  }

  private async launchAvd(name: string, headless: boolean): Promise<ActionResult> {
    const key = name.toLowerCase()
    if (this.spawnedProcs.has(key)) {
      return { ok: false, error: `模拟器 ${name} 正在启动或运行` }
    }
    const env = this.getEnvStatus()
    if (!env.emulatorPath) {
      return {
        ok: false,
        error: '未检测到 Android SDK Emulator（请通过 Android Studio SDK Manager 或 sdkmanager "emulator" 安装）'
      }
    }

    const args = ['-avd', name, '-dns-server', '223.5.5.5,114.114.114.114']
    const proxy = await getMacSystemHttpProxy()
    if (proxy) {
      args.push('-http-proxy', `http://${proxy.host}:${proxy.port}`)
    }
    if (headless) {
      args.push('-no-window', '-no-audio', '-no-boot-anim')
    }

    try {
      const proc = spawn(env.emulatorPath, args, {
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          ...(env.sdkRoot ? { ANDROID_HOME: env.sdkRoot, ANDROID_SDK_ROOT: env.sdkRoot } : {})
        }
      })
      this.spawnedProcs.set(key, proc)
      const clearProcess = (): void => {
        if (this.spawnedProcs.get(key) === proc) this.spawnedProcs.delete(key)
      }
      proc.once('exit', clearProcess)

      let output = ''
      const onData = (d: Buffer): void => {
        if (output.length < 4096) output += d.toString('utf-8')
      }
      proc.stdout?.on('data', onData)
      proc.stderr?.on('data', onData)

      const earlyResult = await new Promise<ActionResult>((resolve) => {
        let settled = false
        const finish = (res: ActionResult): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          proc.stdout?.off('data', onData)
          proc.stderr?.off('data', onData)
          proc.stdout?.destroy()
          proc.stderr?.destroy()
          resolve(res)
        }

        const timer = setTimeout(() => {
          proc.unref()
          finish({
            ok: true,
            message: headless ? `正在后台无头启动 ${name}，请稍候设备自动上线...` : `正在启动模拟器 ${name}...`
          })
        }, 2200)

        proc.once('error', (err) => {
          if (!proc.pid) clearProcess()
          finish({ ok: false, error: err.message })
        })

        proc.once('exit', (code) => {
          const fatalLine = output
            .split(/\r?\n/)
            .find((l) => /FATAL|ERROR/i.test(l))
            ?.trim()
          finish({
            ok: false,
            error: fatalLine || output.trim() || `模拟器启动失败 (exit code ${code ?? 'unknown'})`
          })
        })
      })

      return earlyResult
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async stopAvd(name: string, runningSerial?: string): Promise<ActionResult> {
    return this.withAvdOperation(name, async () => {
      const { avdDir } = getAvdLocation(name)
      await this.stopAndWait(name, avdDir, runningSerial, true)
      return { ok: true, message: `已停止模拟器 ${name}` }
    })
  }

  async wipeAvdData(name: string): Promise<ActionResult> {
    return this.withAvdOperation(name, async () => {
      const location = getAvdLocation(name)
      if (await this.getLiveAvdSerial(name) || await this.isAvdInUse(name, location.avdDir)) {
        return { ok: false, error: `请先停止模拟器 ${name}，再重置数据` }
      }
      const { avdDir } = this.recheckAvdLocation(name, location)
      const removable = ['userdata-qemu.img', 'userdata-qemu.img.qcow2', 'cache.img', 'cache.img.qcow2', 'encryptionkey.img', 'encryptionkey.img.qcow2']
      for (const file of removable) {
        fs.rmSync(path.join(avdDir, file), { force: true })
      }
      fs.rmSync(path.join(avdDir, 'snapshots'), { recursive: true, force: true })
      return { ok: true, message: `已清空 ${name} 的用户数据` }
    })
  }

  async deleteAvd(name: string, runningSerial?: string): Promise<ActionResult> {
    return this.withAvdOperation(name, async () => {
      const location = getAvdLocation(name)
      const freedBytes = getDirSizeBytes(location.avdDir) + fs.statSync(location.iniFile).size
      await this.stopAndWait(name, location.avdDir, runningSerial, false)
      const { avdDir, iniFile } = this.recheckAvdLocation(name, location)
      fs.rmSync(avdDir, { recursive: true })
      fs.rmSync(iniFile)
      const freedGb = (freedBytes / (1024 * 1024 * 1024)).toFixed(2)
      return { ok: true, message: `已彻底删除 ${name} 并释放 ${freedGb} GB 磁盘空间` }
    })
  }

  private async withAvdOperation(name: string, operation: () => Promise<ActionResult>): Promise<ActionResult> {
    if (typeof name !== 'string' || !AVD_NAME_PATTERN.test(name)) {
      return { ok: false, error: '无效的模拟器名称' }
    }
    const key = name.toLowerCase()
    if (this.activeOperations.has(key)) {
      return { ok: false, error: `模拟器 ${name} 正在执行其他操作` }
    }
    this.activeOperations.add(key)
    try {
      return await operation()
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    } finally {
      this.activeOperations.delete(key)
    }
  }

  private recheckAvdLocation(name: string, location: ReturnType<typeof getAvdLocation>): ReturnType<typeof getAvdLocation> {
    const current = getAvdLocation(name)
    if (
      current.avdDir !== location.avdDir || current.dirStat.dev !== location.dirStat.dev ||
      current.dirStat.ino !== location.dirStat.ino
    ) {
      throw new Error(`模拟器 ${name} 的数据目录已变化，请刷新列表后重试`)
    }
    return current
  }

  private async getLiveAvdSerial(name: string): Promise<string | undefined> {
    const adbPath = this.adbPath
    if (!adbPath) return undefined
    const { stdout } = await execAdb(adbPath, ['devices'], 3000)
    const serials = stdout.match(/^emulator-\d+(?=\s)/gm) ?? []
    const matches = await Promise.all(serials.map(async (serial) => {
      const result = await execAdb(adbPath, ['-s', serial, 'emu', 'avd', 'name'], 3000)
      const avdName = result.stdout.split(/\r?\n/)[0]?.trim()
      if (!avdName || !AVD_NAME_PATTERN.test(avdName) || !/^OK\s*$/m.test(result.stdout)) {
        throw new Error(`无法确认运行中的模拟器 ${serial} 的名称`)
      }
      return avdName === name ? serial : undefined
    }))
    const activeSerials = matches.filter((serial) => serial !== undefined)
    if (activeSerials.length > 1) {
      throw new Error(`模拟器 ${name} 有多个运行实例，请先关闭这些实例`)
    }
    return activeSerials[0]
  }

  private async isAvdInUse(name: string, avdDir: string): Promise<boolean> {
    if (this.spawnedProcs.has(name.toLowerCase())) return true
    const lockFiles = ['multiinstance.lock', 'snapshot.lock']
      .map((name) => path.join(avdDir, name))
      .filter((file) => fs.lstatSync(file, { throwIfNoEntry: false }))
    if (lockFiles.length > 0) {
      try {
        const { stdout } = await execFileAsync('/usr/sbin/lsof', ['-t', '--', ...lockFiles], { timeout: 3000 })
        if (stdout.trim()) return true
      } catch (err) {
        const failure = err as Error & { code?: unknown; stdout?: string; stderr?: string }
        if (failure.stdout?.trim()) return true
        if (failure.code !== 1 || failure.stderr?.trim()) {
          throw new Error(`无法确认模拟器 ${name} 的运行锁：${failure.message}`)
        }
      }
    }
    // SDK 在 ADB 上线前及保存快照时也可能持有这些锁。
    return ['hardware-qemu.ini.lock', 'userdata-qemu.img.lock', 'snapshot.lock.lock']
      .some((file) => hasLivePidLock(path.join(avdDir, file)))
  }

  private async stopAndWait(name: string, avdDir: string, expectedSerial: string | undefined, allowUnlistedStop: boolean): Promise<void> {
    const adbPath = this.adbPath
    const serial = await this.getLiveAvdSerial(name)
    const proc = this.spawnedProcs.get(name.toLowerCase())
    if (expectedSerial && serial && serial !== expectedSerial) {
      throw new Error(`模拟器 ${name} 的设备序列号已变化，请刷新列表后重试`)
    }
    if (serial && adbPath) {
      const { stdout, stderr } = await execAdb(adbPath, ['-s', serial, 'emu', 'kill'], 6000)
      if (/^KO\b/m.test(`${stdout}\n${stderr}`)) throw new Error(`停止模拟器 ${name} 失败：${stdout.trim() || stderr.trim()}`)
    } else if (proc && allowUnlistedStop) {
      if (!proc.kill('SIGTERM')) throw new Error(`未能停止模拟器 ${name}`)
    } else if (await this.isAvdInUse(name, avdDir)) {
      throw new Error(`模拟器 ${name} 正在启动、运行或退出，请确认已停止后重试`)
    } else {
      return
    }

    const stopDeadline = Date.now() + 10000
    do {
      if (!await this.isAvdInUse(name, avdDir)) {
        try {
          if (!await this.getLiveAvdSerial(name) && !await this.isAvdInUse(name, avdDir)) return
        } catch {
          // 模拟器退出时控制台可能先于其 ADB 记录关闭，下一轮再次确认。
        }
      }
      await delay(250)
    } while (Date.now() < stopDeadline)
    throw new Error(`未能确认模拟器 ${name} 已停止`)
  }
}
