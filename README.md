# opencode-system-monitor

A compact OpenCode TUI sidebar panel with one line each for the CPU, memory, and disk of the box running the TUI. Click a row to see the processes consuming that resource in a popup. It sits between CURRENT TASK and SUBAGENTS in the sidebar.

```text
┌╌ SYSTEM ╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┐
╎ ● ip-10-72-37-181      up 21h 22m ╎
╎ CPU    ██░░░░░░░░░░░░░░░░░   8.0% ╎
╎ MEMORY ███░░░░░░░░░░░░░░░░  14.7% ╎
╎ DISK   █████████░░░░░░░░░░  45.8% ╎
└╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌╌┘
```

Click `CPU`, `MEMORY`, or `DISK` to open a process popup:

- CPU: top processes by CPU, from `ps -eo pid=,pcpu=,pmem=,rss=,args=`.
- Memory: top processes by resident memory (RSS).
- Disk: top processes by storage I/O over 350 ms, from `/proc/<pid>/io` `read_bytes` and `write_bytes` deltas. Linux only; other platforms show a message instead of the table.

## Install

Add it to `plugins` in your OpenCode config:

```jsonc
"plugins": ["acastro2/opencode-system-monitor#v0.1.1"]
```

OpenCode fetches the package by git tag. The sidebar panel lives in `tui.js`; the package root `index.js` is a no-op server half.

## What it reads

- CPU: `os.cpus()` time delta, sampled every second.
- Memory: `/proc/meminfo` `MemAvailable` on Linux; `/usr/bin/vm_stat` on macOS (Anonymous pages minus Pages purgeable, plus Pages wired down and Pages occupied by compressor, the same total as Activity Monitor's Memory Used); `os.freemem()` elsewhere or when either source fails.
- Disk: `fs.statfsSync("/")`, with used = blocks minus free blocks and free = blocks available to the user.
- Uptime: `os.uptime()`.

Status turns amber at 75% CPU or 80% memory/disk, and red at 90% for any of them. The header shows `▲ WARN` or `✕ CRIT`, and the affected row and value take the status color.

The sidebar has no slot-order option in the plugin API, so the panel places its node between `CURRENT TASK` and `SUBAGENTS` itself. That part depends on host layout; if OpenCode adds an order option, use it instead.

Debug log: `/tmp/opencode-system-monitor.log`.
