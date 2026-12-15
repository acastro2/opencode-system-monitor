// Process snapshot helpers for the SYSTEM popup.

import fs from "node:fs"
import { execFile } from "node:child_process"

const GIB = 1024 * 1024 * 1024

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

export function listProcesses() {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-eo", "pid=,pcpu=,pmem=,rss=,args="],
      {
        timeout: 2000,
        maxBuffer: 4 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C" },
      },
      (error, stdout) => {
        if (error) return resolve([])
        const rows = []
        for (const line of stdout.split("\n")) {
          const match = /^\s*(\d+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)(?:\s+(.*))?$/.exec(line)
          if (!match) continue
          rows.push({
            pid: Number(match[1]),
            cpu: Number(match[2]),
            mem: Number(match[3]),
            rss: Number(match[4]) * 1024,
            command: (match[5] ?? "").trim(),
          })
        }
        resolve(rows)
      },
    )
  })
}

function readProcIo(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/io`, "utf8")
    const read = /^read_bytes:\s+(\d+)$/m.exec(text)?.[1]
    const write = /^write_bytes:\s+(\d+)$/m.exec(text)?.[1]
    if (read === undefined && write === undefined) return null
    return { read: Number(read ?? 0), write: Number(write ?? 0) }
  } catch {
    return null
  }
}

/**
 * Samples per-process storage I/O over durationMs. Resolves null when /proc
 * is not available; resolves [] when no process did disk I/O in the window.
 */
export async function sampleDiskIo(durationMs = 350) {
  let pids
  try {
    pids = fs
      .readdirSync("/proc")
      .filter((name) => /^\d+$/.test(name))
  } catch {
    return null
  }
  const before = new Map()
  for (const pid of pids) {
    const io = readProcIo(pid)
    if (io) before.set(pid, io)
  }
  if (before.size === 0) return null
  await new Promise((resolve) => setTimeout(resolve, durationMs))
  const rows = []
  const factor = 1000 / durationMs
  for (const [pid, previous] of before) {
    const current = readProcIo(pid)
    if (!current) continue
    const read = Math.max(0, current.read - previous.read)
    const write = Math.max(0, current.write - previous.write)
    const total = read + write
    if (total <= 0) continue
    rows.push({
      pid: Number(pid),
      read: read * factor,
      write: write * factor,
      total: total * factor,
    })
  }
  rows.sort((a, b) => b.total - a.total)
  return rows
}

export function formatRss(bytes) {
  const value = Math.max(0, bytes)
  if (value < 1024 * 1024) return `${Math.round(value / 1024)} MB`
  if (value < GIB) return `${(value / (1024 * 1024)).toFixed(value < 100 * 1024 * 1024 ? 1 : 0)} MB`
  return `${(value / GIB).toFixed(1)} GB`
}

export function formatRate(bytesPerSecond) {
  const value = Math.max(0, bytesPerSecond)
  if (value < 1024) return `${Math.round(value)} B/s`
  if (value < 1024 * 1024) {
    const kb = value / 1024
    return `${kb >= 100 ? Math.round(kb) : kb.toFixed(kb >= 10 ? 0 : 1)} KB/s`
  }
  if (value < GIB) {
    const mb = value / (1024 * 1024)
    return `${mb >= 100 ? Math.round(mb) : mb.toFixed(mb >= 10 ? 0 : 1)} MB/s`
  }
  const gb = value / GIB
  return `${gb >= 100 ? Math.round(gb) : gb.toFixed(1)} GB/s`
}

export function topBy(rows, metric, limit = 12) {
  const copy = [...rows]
  if (metric === "memory") copy.sort((a, b) => b.rss - a.rss)
  else copy.sort((a, b) => b.cpu - a.cpu)
  return copy.slice(0, limit)
}
