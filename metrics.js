// System metrics sampler for the OpenCode TUI sidebar.
//
// Linux reads /proc/meminfo for available memory. Other platforms fall back
// to os.freemem().

import fs from "node:fs"
import os from "node:os"

let previousCpu

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function readCpuTimes() {
  let idle = 0
  let total = 0
  for (const cpu of os.cpus()) {
    const t = cpu.times
    idle += t.idle
    total += t.user + t.nice + t.sys + t.idle + t.irq
  }
  return { idle, total }
}

function sampleCpu() {
  const current = readCpuTimes()
  if (!previousCpu) {
    previousCpu = current
    return null
  }
  const total = current.total - previousCpu.total
  const idle = current.idle - previousCpu.idle
  previousCpu = current
  if (total <= 0) return 0
  return clamp(100 * (1 - idle / total), 0, 100)
}

function sampleMemory() {
  const total = os.totalmem()
  let available = os.freemem()
  try {
    const info = fs.readFileSync("/proc/meminfo", "utf8")
    const totalKb = /^MemTotal:\s+(\d+)\s+kB$/m.exec(info)?.[1]
    const availableKb = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(info)?.[1]
    if (totalKb && availableKb) available = Number(availableKb) * 1024
    else if (totalKb) {
      const freeKb = /^MemFree:\s+(\d+)\s+kB$/m.exec(info)?.[1]
      const buffersKb = /^Buffers:\s+(\d+)\s+kB$/m.exec(info)?.[1]
      const cachedKb = /^Cached:\s+(\d+)\s+kB$/m.exec(info)?.[1]
      if (freeKb) available = (Number(freeKb) + Number(buffersKb ?? 0) + Number(cachedKb ?? 0)) * 1024
    }
  } catch {
    // Not Linux, or /proc/meminfo is not readable. os.freemem() is the fallback.
  }
  if (total <= 0) return { percent: 0 }
  const used = clamp(total - available, 0, total)
  return { percent: (used / total) * 100 }
}

function sampleDisk(path = "/") {
  try {
    const stats = fs.statfsSync(path)
    const free = Number(stats.bavail) * Number(stats.bsize)
    const used = Number(stats.blocks - stats.bfree) * Number(stats.bsize)
    const usable = used + free
    return { percent: usable > 0 ? clamp((used / usable) * 100, 0, 100) : 0 }
  } catch {
    return null
  }
}

/**
 * Take one sample. Call again about a second later for an accurate CPU rate,
 * because CPU usage is a delta from the previous sample.
 */
export function sampleSystem(now = Date.now(), path = "/") {
  return {
    at: now,
    cpu: sampleCpu(),
    memory: sampleMemory(),
    disk: sampleDisk(path),
    uptime: os.uptime(),
    host: os.hostname(),
  }
}

export function formatUptime(seconds) {
  const total = Math.max(0, Math.floor(seconds))
  const days = Math.floor(total / 86400)
  const hours = Math.floor((total % 86400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days}d ${String(hours).padStart(2, "0")}h`
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`
  return `${minutes}m`
}
