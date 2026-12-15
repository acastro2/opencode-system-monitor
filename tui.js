// SYSTEM panel for the OpenCode TUI sidebar.
//
// One compact row each for CPU, memory, and disk: the meter and percentage
// sit on the same line. Click a row for the processes consuming that resource.
// The panel reads local OS counters and never touches the network.

import { appendFileSync } from "node:fs"
import {
  BoxRenderable,
  RGBA,
  Renderable,
  ScrollBoxRenderable,
  TextAttributes,
  TextRenderable,
} from "@opentui/core"
import { formatUptime, sampleSystem } from "./metrics.js"
import { formatRate, formatRss, listProcesses, sampleDiskIo, topBy } from "./processes.js"

const LOG = "/tmp/opencode-system-monitor.log"
const SAMPLE_MS = 1000
const PRIME_MS = 300
const ROWS = 6
const ROW = { host: 1, cpu: 2, memory: 3, disk: 4 }
const LABEL_WIDTH = 6
const VALUE_WIDTH = 6
const TOP_ROWS = 10
const DISK_SAMPLE_MS = 350

// Ops Console dark tokens: one orange signal, neutral lines, fixed statuses.
const SIGNAL = "#FF8642"
const WARN = "#D29922"
const CRIT = "#F85149"
const FALLBACK_BORDER = "#454A52"
const FALLBACK_TRACK = "#2A2D32"
const FALLBACK_MUTED = "#8D939B"

const METRICS = {
  cpu: { title: " CPU consumers ", header: "Top processes by CPU", empty: "No processes found." },
  memory: { title: " Memory consumers ", header: "Top processes by memory (RSS)", empty: "No processes found." },
  disk: { title: " Disk consumers ", header: `Top processes by storage I/O over ${DISK_SAMPLE_MS} ms`, empty: "No process did storage I/O in that window." },
}

function debug(line) {
  try {
    appendFileSync(LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // A log that cannot be written must never break the TUI.
  }
}

function asColor(value, fallbackHex) {
  if (value && typeof value === "object" && "r" in value && "g" in value && "b" in value) {
    return RGBA.fromValues(value.r, value.g, value.b, value.a ?? 1)
  }
  if (typeof value === "string") return RGBA.fromHex(value)
  return RGBA.fromHex(fallbackHex)
}

function makePalette(theme) {
  return {
    base: asColor(theme?.text?.base, "#E3E5E8"),
    muted: asColor(theme?.text?.muted, FALLBACK_MUTED),
    border: asColor(theme?.border?.base ?? theme?.text?.faint, FALLBACK_BORDER),
    track: asColor(theme?.background?.raised ?? theme?.border?.muted, FALLBACK_TRACK),
    signal: RGBA.fromHex(SIGNAL),
    warn: RGBA.fromHex(WARN),
    crit: RGBA.fromHex(CRIT),
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value))
}

function truncate(text, max) {
  if (max <= 0) return ""
  if (text.length <= max) return text
  if (max === 1) return "…"
  return `${text.slice(0, max - 1)}…`
}

function statusOf(percent, warn, crit) {
  if (percent === null || percent === undefined) return { key: "ok", label: "" }
  if (percent >= crit) return { key: "crit", label: "✕ CRIT" }
  if (percent >= warn) return { key: "warn", label: "▲ WARN" }
  return { key: "ok", label: "" }
}

function formatPercent(percent) {
  return percent === null || percent === undefined ? "—" : `${percent.toFixed(1)}%`
}

function firstLine(node, depth = 0) {
  if (typeof node?.plainText === "string" && node.plainText.trim()) return node.plainText.trim()
  if (depth >= 4 || typeof node?.getChildren !== "function") return ""
  for (const child of node.getChildren()) {
    const text = firstLine(child, depth + 1)
    if (text) return text
  }
  return ""
}

function hasTitle(node, pattern, depth = 0) {
  if (typeof node?.title === "string" && pattern.test(node.title.trim())) return true
  if (depth >= 3 || typeof node?.getChildren !== "function") return false
  return node.getChildren().some((child) => hasTitle(child, pattern, depth + 1))
}

// The slot API can only append to sidebar.content. OpenCode has no slot order
// option, so arrange our node between CURRENT TASK and SUBAGENTS ourselves.
// shortcut: depends on host layout (not plugin API); delete when OpenCode adds
// an order option.
function placePanel(panel) {
  if (!panel || panel.isDestroyed) return
  let node = panel
  for (let level = 0; level < 3 && node?.parent; level++, node = node.parent) {
    const parent = node.parent
    const siblings = parent.getChildren?.() ?? []
    const currentTask = siblings.find((sibling) => sibling !== node && hasTitle(sibling, /^CURRENT TASK$/i))
    if (!currentTask) continue
    const subagents = siblings.find(
      (sibling) => sibling !== node && sibling !== currentTask && /^SUBAGENTS\b/i.test(firstLine(sibling)),
    )

    if (siblings.indexOf(node) !== siblings.indexOf(currentTask) + 1) {
      parent.remove(node)
      const remaining = parent.getChildren()
      const anchor = remaining[remaining.indexOf(currentTask) + 1]
      if (anchor) parent.insertBefore(node, anchor)
      else parent.add(node)
    }

    if (subagents) {
      const current = parent.getChildren()
      const selfIndex = current.indexOf(node)
      if (current.indexOf(subagents) !== selfIndex + 1) {
        parent.remove(subagents)
        const remaining = parent.getChildren()
        const anchor = remaining[remaining.indexOf(node) + 1]
        if (anchor) parent.insertBefore(subagents, anchor)
        else parent.add(subagents)
      }
    }
    return
  }
}

class SystemPanel extends Renderable {
  static nativeIntegration = { kind: "custom", body: "host" }

  constructor(ctx, options) {
    const { palette, onSelect, ...renderOptions } = options
    super(ctx, renderOptions)
    this.palette = palette
    this.onSelect = onSelect
    this.model = null
    this.onMouseDown = (event) => {
      let row = Math.trunc(event.y - this.screenY)
      if (row < 0 || row >= ROWS) row = Math.trunc(event.y)
      const metric = row === ROW.memory ? "memory" : row === ROW.disk ? "disk" : "cpu"
      this.onSelect?.(metric)
    }
  }

  setModel(model) {
    this.model = model
    this.requestRender()
  }

  renderSelf(buffer) {
    const model = this.model
    if (!model) return
    const width = Math.trunc(this.width)
    const height = Math.trunc(this.height)
    if (width < 24 || height < ROWS) return

    const x = this.buffered ? 0 : Math.trunc(this.screenX)
    const y = this.buffered ? 0 : Math.trunc(this.screenY)
    const palette = this.palette
    const bold = TextAttributes.BOLD

    const put = (text, col, row, color, attributes = 0) => {
      if (!text || col >= width || row < 0 || row >= height) return
      buffer.drawText(text, x + col, y + row, color, undefined, attributes)
    }

    const contentCol = 2
    const cw = width - 4

    // Frame: dashed box with a solid signal title.
    put("┌", 0, 0, palette.border)
    put("╌", 1, 0, palette.border)
    put(" SYSTEM ", 2, 0, palette.signal, bold)
    const titleEnd = 10
    if (width - titleEnd - 1 > 0) put("╌".repeat(width - titleEnd - 1), titleEnd, 0, palette.border)
    put("┐", width - 1, 0, palette.border)
    put("└", 0, height - 1, palette.border)
    put("╌".repeat(Math.max(0, width - 2)), 1, height - 1, palette.border)
    put("┘", width - 1, height - 1, palette.border)
    for (let row = 1; row < height - 1; row++) {
      put("╎", 0, row, palette.border)
      put("╎", width - 1, row, palette.border)
    }

    const cpuStatus = statusOf(model.cpu, 75, 90)
    const memStatus = statusOf(model.memory?.percent, 80, 90)
    const diskStatus = statusOf(model.disk?.percent, 80, 90)
    const statuses = [cpuStatus, memStatus, diskStatus]
    const worst = statuses.some((s) => s.key === "crit") ? "crit" : statuses.some((s) => s.key === "warn") ? "warn" : "ok"
    const statusText = worst === "crit" ? "✕ CRIT" : worst === "warn" ? "▲ WARN" : ""
    const statusColor = (key, fallback) => (key === "crit" ? palette.crit : key === "warn" ? palette.warn : fallback)

    // Host row: orange LED, hostname, uptime or warning word.
    const right = statusText || `up ${formatUptime(model.uptime)}`
    const rightColor = statusText ? statusColor(worst, palette.muted) : palette.muted
    const host = truncate(model.host, Math.max(0, cw - right.length - 3))
    put("●", contentCol, ROW.host, palette.signal)
    put(host, contentCol + 2, ROW.host, palette.base)
    put(right, contentCol + cw - right.length, ROW.host, rightColor, statusText ? bold : 0)

    const drawMetric = (row, label, percent, status) => {
      const tone = statusColor(status.key, palette.base)
      const labelColor = status.key === "ok" ? palette.muted : tone
      put(label.padEnd(LABEL_WIDTH), contentCol, row, labelColor, bold)

      const barCol = contentCol + LABEL_WIDTH + 1
      const barWidth = Math.max(1, cw - LABEL_WIDTH - VALUE_WIDTH - 2)
      const ratio = percent === null || percent === undefined ? 0 : clamp(percent, 0, 100)
      const filled = clamp(Math.round((ratio / 100) * barWidth), 0, barWidth)
      if (filled > 0) put("█".repeat(filled), barCol, row, statusColor(status.key, palette.signal))
      if (filled < barWidth) put("░".repeat(barWidth - filled), barCol + filled, row, palette.track)

      const value = formatPercent(percent)
      put(value, contentCol + cw - value.length, row, tone, bold)
    }

    drawMetric(ROW.cpu, "CPU", model.cpu, cpuStatus)
    drawMetric(ROW.memory, "MEMORY", model.memory?.percent, memStatus)
    drawMetric(ROW.disk, "DISK", model.disk?.percent, diskStatus)
  }
}

export default {
  id: "opencode.system-monitor",
  setup(context) {
    const renderer = context.renderer
    const theme = context.theme
    const palette = makePalette(theme)
    let panel
    let model
    let timer
    let stopped = false
    let dialogOpen = false
    let busy = false

    const live = () => panel && !panel.isDestroyed

    function line(content, fg, options = {}) {
      return new TextRenderable(renderer, {
        content,
        height: 1,
        wrapMode: "none",
        truncate: true,
        flexShrink: 0,
        fg,
        ...options,
      })
    }

    function buildColumnHead(columns) {
      const row = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, width: "100%", flexShrink: 0 })
      for (const [text, width] of columns) {
        row.add(line(text.padStart(width), theme.text.muted, { attributes: TextAttributes.BOLD }))
      }
      row.add(line("COMMAND", theme.text.muted, { attributes: TextAttributes.BOLD, flexGrow: 1, flexShrink: 1, minWidth: 0 }))
      return row
    }

    function buildDataRow(columns, command, highlightIndex = -1) {
      const row = new BoxRenderable(renderer, { flexDirection: "row", gap: 1, width: "100%", flexShrink: 0 })
      columns.forEach(([text, width], index) => {
        const highlighted = index === highlightIndex
        row.add(
          line(text.padStart(width), highlighted ? palette.signal : theme.text.base, {
            attributes: highlighted ? TextAttributes.BOLD : 0,
          }),
        )
      })
      row.add(line(command, theme.text.base, { flexGrow: 1, flexShrink: 1, minWidth: 0 }))
      return row
    }

    function buildConsumersView(metric, rows, byPid, diskUnavailable) {
      const meta = METRICS[metric]
      const shell = new BoxRenderable(renderer, {
        flexDirection: "column",
        width: "100%",
        border: true,
        borderStyle: "rounded",
        borderColor: palette.border,
        title: meta.title,
        titleColor: palette.signal,
        bottomTitle: " esc close ",
        bottomTitleColor: theme.text.muted,
        bottomTitleAlignment: "right",
        paddingLeft: 1,
        paddingRight: 1,
        paddingTop: 1,
        paddingBottom: 1,
      })
      const summary = `CPU ${formatPercent(model?.cpu)} · MEMORY ${formatPercent(model?.memory?.percent)} · DISK ${formatPercent(model?.disk?.percent)}`
      shell.add(line(summary, theme.text.muted, { flexShrink: 0 }))
      shell.add(line(meta.header, theme.text.muted, { flexShrink: 0 }))
      shell.add(line("", theme.text.muted, { flexShrink: 0, height: 1 }))

      if (diskUnavailable) {
        shell.add(line("Disk I/O sampling is not available on this host.", theme.text.muted, { flexShrink: 0 }))
        return shell
      }
      if (rows.length === 0) {
        shell.add(line(meta.empty, theme.text.muted, { flexShrink: 0 }))
        return shell
      }

      const terminalRows = renderer.height ?? renderer.terminalHeight ?? 40
      const scroll = new ScrollBoxRenderable(renderer, {
        width: "100%",
        maxHeight: Math.max(8, Math.floor(terminalRows * 0.55)),
        scrollY: true,
      })

      if (metric === "disk") {
        const columns = [
          ["PID", 7],
          ["READ/s", 10],
          ["WRITE/s", 10],
          ["TOTAL/s", 10],
        ]
        scroll.add(buildColumnHead(columns))
        rows.forEach((row, index) => {
          const command = byPid.get(row.pid)?.command || `[${row.pid}]`
          scroll.add(
            buildDataRow(
              [
                [String(row.pid), 7],
                [formatRate(row.read), 10],
                [formatRate(row.write), 10],
                [formatRate(row.total), 10],
              ],
              truncate(command, 38),
              index === 0 ? 3 : -1,
            ),
          )
        })
      } else {
        const columns = [
          ["PID", 7],
          ["CPU%", 7],
          ["MEM%", 7],
          ["RSS", 9],
        ]
        const metricColumn = metric === "cpu" ? 1 : 2
        scroll.add(buildColumnHead(columns))
        rows.forEach((row, index) => {
          scroll.add(
            buildDataRow(
              [
                [String(row.pid), 7],
                [`${row.cpu.toFixed(1)}%`, 7],
                [`${row.mem.toFixed(1)}%`, 7],
                [formatRss(row.rss), 9],
              ],
              truncate(row.command || `[${row.pid}]`, 48),
              index === 0 ? metricColumn : -1,
            ),
          )
        })
      }
      shell.add(scroll)
      return shell
    }

    async function openConsumers(metric) {
      if (dialogOpen || busy || stopped) return
      if (!METRICS[metric]) return
      busy = true
      try {
        const processes = await listProcesses()
        let rows
        let diskUnavailable = false
        if (metric === "disk") {
          const io = await sampleDiskIo(DISK_SAMPLE_MS)
          if (io === null) {
            rows = []
            diskUnavailable = true
          } else {
            rows = io.slice(0, TOP_ROWS)
          }
        } else {
          rows = topBy(processes, metric, TOP_ROWS)
        }
        if (stopped) return
        const byPid = new Map(processes.map((proc) => [proc.pid, proc]))
        const view = buildConsumersView(metric, rows, byPid, diskUnavailable)
        dialogOpen = true
        debug(`dialog open metric=${metric} rows=${rows.length}`)
        context.ui.dialog.show(
          () => view,
          () => {
            dialogOpen = false
            debug("dialog closed")
          },
        )
        context.ui.dialog.set({ size: "large", centered: true })
      } catch (error) {
        debug(`dialog failed: ${error?.stack ?? error}`)
        context.ui.toast.show({ message: "Could not read the process list", variant: "error" })
      } finally {
        busy = false
      }
    }

    function mount() {
      panel = new SystemPanel(renderer, {
        width: "100%",
        height: ROWS,
        flexShrink: 0,
        marginTop: 1,
        visible: false,
        palette,
        onSelect: openConsumers,
      })
      if (model && live()) {
        panel.setModel(model)
        panel.visible = true
      }
    }

    function publish(sample) {
      model = sample
      if (!live()) return
      panel.setModel(model)
      if (!panel.visible) panel.visible = true
    }

    function schedule(ms) {
      if (stopped) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(step, ms)
      timer.unref?.()
    }

    function step() {
      timer = undefined
      try {
        placePanel(panel)
        const sample = sampleSystem()
        // The first sample is the baseline for the CPU delta.
        if (sample.cpu === null) {
          schedule(PRIME_MS)
          return
        }
        publish(sample)
        schedule(SAMPLE_MS)
      } catch (error) {
        debug(`sample failed: ${error?.stack ?? error}`)
        schedule(SAMPLE_MS)
      }
    }

    mount()
    const unregisterSlot = context.ui.slot({
      append: "sidebar.content",
      render: () => {
        if (!live()) {
          mount()
        }
        // The host attaches the node after render returns; place it then.
        setTimeout(() => {
          try {
            if (live()) placePanel(panel)
          } catch (error) {
            debug(`place failed: ${error?.message ?? error}`)
          }
        }, 50).unref?.()
        return panel
      },
    })

    const closeCommand = (id) => ({
      id,
      title: "Close system consumers",
      bind: "escape",
      palette: false,
      enabled: () => dialogOpen,
      run: () => {
        dialogOpen = false
        context.ui.dialog.clear()
        debug("dialog closed by esc")
        return true
      },
    })
    context.keymap.layer(() => ({
      mode: "global",
      priority: 100,
      commands: [closeCommand("opencode.system-monitor.close")],
    }))
    context.keymap.layer(() => ({
      mode: "modal",
      priority: 100,
      commands: [closeCommand("opencode.system-monitor.close.modal")],
    }))

    schedule(0)
    debug(`setup theme=${Object.keys(context.theme ?? {}).join(",")}`)
    debug(`palette border=${palette.border.toString()} track=${palette.track.toString()}`)

    return () => {
      stopped = true
      if (timer) clearTimeout(timer)
      timer = undefined
      unregisterSlot?.()
      if (dialogOpen) {
        dialogOpen = false
        context.ui.dialog.clear()
      }
      if (live()) panel.destroy?.()
      debug("cleanup")
    }
  },
}
