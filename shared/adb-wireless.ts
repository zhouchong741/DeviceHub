export type AdbMdnsType = '_adb._tcp' | '_adb-tls-connect._tcp' | '_adb-tls-pairing._tcp'

export function getAdbNetworkHost(serial: string): string | undefined {
  const match = /^\[([\da-f:.]+(?:%[\w.-]+)?)\]:(\d{1,5})$|^([a-z\d_.-]+):(\d{1,5})$/i.exec(serial)
  if (!match) return undefined
  const port = Number(match[2] ?? match[4])
  return port > 0 && port <= 65535 ? (match[1] ?? match[3]).toLowerCase().replace(/\.$/, '') : undefined
}

export function normalizeAdbMdnsName(name: string): string {
  return name.toLowerCase().replace(/(?:\.local)?\.?$/, '')
}

export function isWirelessAdbSerial(serial: string): boolean {
  return getAdbNetworkHost(serial) !== undefined || /.+\._adb(?:-tls-connect)?\._tcp$/.test(normalizeAdbMdnsName(serial))
}
