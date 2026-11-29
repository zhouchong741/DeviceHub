import { execFile, spawn } from 'child_process'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { promisify } from 'util'
import type { ScreenshotResult } from '../types'

const execFileAsync = promisify(execFile)

export async function execAdb(
  adbPath: string,
  args: string[],
  timeoutMs = 15000,
  signal?: AbortSignal
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync(adbPath, args, {
    timeout: timeoutMs,
    maxBuffer: 8 * 1024 * 1024,
    signal
  })
  return { stdout, stderr }
}

export async function pushFile(
  adbPath: string,
  serial: string,
  localPath: string,
  remotePath: string,
  signal?: AbortSignal
): Promise<void> {
  await execAdb(adbPath, ['-s', serial, 'push', localPath, remotePath], 30000, signal)
}

export async function forwardPort(
  adbPath: string,
  serial: string,
  remoteAbstract: string
): Promise<number> {
  const remote = `localabstract:${remoteAbstract}`
  try {
    const { stdout } = await execAdb(adbPath, ['-s', serial, 'forward', 'tcp:0', remote], 10000)
    const port = Number(stdout.trim())
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      throw new Error('ADB 没有返回有效的转发端口')
    }
    return port
  } catch (error) {
    // ADB 可能已经创建转发，但客户端未收到端口响应。只回收本次会话的远端套接字。
    try {
      const { stdout } = await execAdb(adbPath, ['forward', '--list'], 5000)
      for (const line of stdout.trim().split(/\r?\n/)) {
        const [device, local, endpoint] = line.trim().split(/\s+/)
        if (device === serial && endpoint === remote && /^tcp:\d+$/.test(local)) {
          await removeForward(adbPath, serial, Number(local.slice(4)))
        }
      }
    } catch {
      // ADB 已关闭或设备已断开时，保留原始错误。
    }
    throw error
  }
}

export async function removeForward(adbPath: string, serial: string, localPort: number): Promise<void> {
  try {
    await execAdb(adbPath, ['-s', serial, 'forward', '--remove', `tcp:${localPort}`], 5000)
  } catch {
    // 设备拔出或端口已被清理时忽略错误
  }
}

export async function installApk(
  adbPath: string,
  serial: string,
  apkPath: string
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { stdout, stderr } = await execAdb(adbPath, ['-s', serial, 'install', '-r', '-d', apkPath], 120000)
    const combined = `${stdout}\n${stderr}`.trim()
    if (/\bSuccess\b/i.test(combined)) {
      return { ok: true }
    }
    const failMatch = combined.match(/Failure\s*\[([^\]]+)\]/i)
    return {
      ok: false,
      error: failMatch ? failMatch[1] : combined || 'adb install 未返回 Success'
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    const failMatch = msg.match(/Failure\s*\[([^\]]+)\]/i)
    return { ok: false, error: failMatch ? failMatch[1] : msg }
  }
}

export async function pushToDownload(
  adbPath: string,
  serial: string,
  localPath: string
): Promise<{ ok: boolean; remotePath: string; error?: string }> {
  const remotePath = `/sdcard/Download/${path.basename(localPath)}`
  try {
    await execAdb(adbPath, ['-s', serial, 'push', localPath, remotePath], 120000)
    return { ok: true, remotePath }
  } catch (err) {
    return {
      ok: false,
      remotePath,
      error: err instanceof Error ? err.message : String(err)
    }
  }
}

export function captureScreenshot(
  adbPath: string,
  serial: string,
  deviceLabel: string
): Promise<ScreenshotResult> {
  return new Promise((resolve) => {
    const child = spawn(adbPath, ['-s', serial, 'exec-out', 'screencap', '-p'])
    const chunks: Buffer[] = []
    const errChunks: Buffer[] = []

    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      resolve({ ok: false, error: '截图超时，请检查设备响应状态。' })
    }, 15000)

    child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => errChunks.push(chunk))

    child.on('error', (err) => {
      clearTimeout(timer)
      resolve({ ok: false, error: err.message })
    })

    child.on('close', (code) => {
      clearTimeout(timer)
      if (code !== 0) {
        const stderr = Buffer.concat(errChunks).toString('utf-8').trim()
        resolve({ ok: false, error: stderr || `screencap exited with code ${code}` })
        return
      }
      const png = Buffer.concat(chunks)
      if (png.length < 8 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) {
        resolve({ ok: false, error: '未获取到有效的 PNG 截图数据。' })
        return
      }

      try {
        const dir = path.join(os.homedir(), 'Pictures', 'DroidWall')
        fs.mkdirSync(dir, { recursive: true })
        const safeLabel = (deviceLabel || serial).replace(/[^a-zA-Z0-9._-]+/g, '_')
        const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
        const filePath = path.join(dir, `${safeLabel}_${stamp}.png`)
        fs.writeFileSync(filePath, png)
        resolve({ ok: true, filePath })
      } catch (err) {
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  })
}
