/**
 * sidebar-lite v1.0.0 — 对话侧边栏精简（Hermes 桌面插件）
 *
 * 针对新版门户侧边栏「设备 → 智能体 → 对话」三级嵌套太深：
 *  1) 入口在状态栏右侧 chip「侧栏精简」，点开管理面板；
 *  2) 面板里可隐藏设备 / 智能体（各自独立开关，持久化在插件 storage）；
 *  3) 隐藏的设备与智能体不在侧边栏显示（应用自带的「已隐藏的智能体」折叠区也一并收起，
 *     可在本面板「显示」恢复）；
 *  4) 扁平模式（默认开）：去掉「设备」「智能体」两级，只显示所选智能体的对话列表；
 *     置顶区与智能体内部的项目分组原样保留。当前智能体在面板里点选，未点选时跟随
 *     当前打开的对话。
 *
 * 关键约束（改动前先读）：
 *  - SDK 没有「侧边栏数据过滤」接口，插件只能注入 <style> 隐藏已经渲染出来的 DOM。
 *    因此这里全部基于新版门户侧边栏的稳定标记：
 *      [data-slot="gateway-group"]   设备（机器）一组
 *      [data-slot="gateway-heading"] 设备行，aria-label = 设备名，aria-current="true" = 当前设备
 *      [data-slot="agent-group"]     智能体一组，aria-label = "智能体名 · 设备名"
 *      [data-slot="agent-heading"]   智能体行，data-active-agent 存在 = 当前对话所属智能体
 *      .portal-hidden-agents         应用自带的「已隐藏的智能体」折叠区
 *    设备/智能体改名或新版 UI 改 DOM 结构时需要跟着调整；同名设备/智能体无法区分。
 *  - 隐藏只是 display:none，不删除会话、不停止后台；折叠的设备其下智能体不挂载，
 *    扁平模式会自动把设备/所选智能体展开（通过点击原生折叠按钮，状态持久在应用侧）。
 *  - 状态栏条目必须是 data 型 + toggleLabel 才进状态栏右键「显示/隐藏」清单，
 *    且 data.render 没有宿主错误边界 → 自带 ChipBoundary。
 */

import {
  Button,
  Popover,
  PopoverContent,
  PopoverTrigger,
  Switch,
  atom,
  cn,
  host,
  icons,
  useValue
} from '@hermes/plugin-sdk'
import { Component, useEffect, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'sidebar-lite'
const STYLE_ID = 'sidebar-lite-style'
const STORAGE_KEY = 'state'
const DEFAULTS = { hiddenDevices: [], hiddenAgents: [], selectedAgent: null, flatMode: true }

let pluginCtx = null

/** 持久化设置（内存副本 + 原子通知 UI）。 */
const $state = atom({ ...DEFAULTS })

/** 侧边栏扫描结果：设备、智能体、当前项、应用自带隐藏列表。 */
const $info = atom({
  ready: false,
  devices: [],
  agents: [],
  activeAgent: null,
  activeDevice: null,
  coreHidden: []
})

/** 设备名 → 该设备下出现过的智能体 aria-label（设备折叠时 DOM 里没有，面板靠它继续列出）。 */
const knownByDevice = new Map()

/** ── 设置存取 ──────────────────────────────────────────────────────────── */

function readState() {
  const raw = pluginCtx ? pluginCtx.storage.get(STORAGE_KEY, null) : null
  const s = raw && typeof raw === 'object' ? raw : {}

  return {
    hiddenDevices: Array.isArray(s.hiddenDevices)
      ? s.hiddenDevices.filter(v => typeof v === 'string' && v)
      : [],
    hiddenAgents: Array.isArray(s.hiddenAgents)
      ? s.hiddenAgents.filter(v => typeof v === 'string' && v)
      : [],
    selectedAgent: typeof s.selectedAgent === 'string' && s.selectedAgent ? s.selectedAgent : null,
    flatMode: s.flatMode !== false
  }
}

function updateState(patch) {
  const next = { ...$state.get(), ...patch }
  $state.set(next)

  try {
    pluginCtx?.storage.set(STORAGE_KEY, next)
  } catch {
    /* 忽略写入失败 */
  }

  apply()
}

function effectiveTarget(st, info) {
  if (st.selectedAgent) return st.selectedAgent
  if (info.activeAgent) return info.activeAgent
  const inActiveDevice = info.activeDevice ? info.agents.find(a => a.device === info.activeDevice) : null

  return (inActiveDevice || info.agents[0])?.label || null
}

/** 把完整 aria-label（"名字 · 设备"）拆成名字与设备。 */
function splitAgent(label, device) {
  if (!label) return { name: '', gateway: '' }

  if (device) {
    const suffix = ` · ${device}`

    if (label.endsWith(suffix)) return { name: label.slice(0, -suffix.length), gateway: device }
  }

  const i = label.lastIndexOf(' · ')

  return i > 0 ? { name: label.slice(0, i), gateway: label.slice(i + 3) } : { name: label, gateway: '' }
}

const nameOf = (label, device) => splitAgent(label, device).name

/** ── 注入样式 ──────────────────────────────────────────────────────────── */

const cssString = value => String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
const attr = (name, value) => `[${name}="${cssString(value)}"]`

function buildCss(st, info) {
  const rules = []

  // 1) 应用自带的「已隐藏的智能体」折叠区：隐藏的智能体不在侧边栏再出现，
  //    恢复入口在本插件面板里（扫描时把该折叠区临时展开，拿到每个智能体的「显示」按钮）。
  rules.push('.portal-hidden-agents { display: none !important; }')

  // 2) 手动隐藏的设备 / 智能体
  for (const device of st.hiddenDevices) {
    rules.push(
      `[data-slot="gateway-group"]:has([data-slot="gateway-heading"]${attr('aria-label', device)}) { display: none !important; }`
    )
  }

  for (const agent of st.hiddenAgents) {
    rules.push(`[data-slot="agent-group"]${attr('aria-label', agent)} { display: none !important; }`)
  }

  // 3) 扁平模式：拉平「设备 → 智能体」两层，只留当前智能体的对话（置顶、项目分组保留）
  if (st.flatMode) {
    const target = effectiveTarget(st, info)

    if (target) {
      const t = attr('aria-label', target)

      rules.push('[data-slot="gateway-heading"] { display: none !important; }')
      rules.push('[data-slot="agent-section"] > .portal-section-header { display: none !important; }')
      rules.push(`[data-slot="agent-group"]:not(${t}) { display: none !important; }`)
      rules.push(`[data-slot="agent-group"]${t} [data-slot="agent-heading"] { display: none !important; }`)
      rules.push(
        `.portal-agent-section:not(:has([data-slot="agent-group"]${t})) { display: none !important; }`
      )
      // 没有任何智能体的设备组（如不可达连接）只剩「暂无智能体。」空状态，扁平模式下整组藏掉
      rules.push(
        '[data-slot="gateway-group"]:not(:has([data-slot="agent-group"])) { display: none !important; }'
      )
    }
  }

  // 4) 面板行悬停/选中态（插件自己的类名不在应用编译出的 Tailwind 里，直接写进注入样式）
  rules.push('.sidebar-lite-row:hover { background: var(--ui-bg-tertiary); }')
  rules.push('.sidebar-lite-row[data-selected="true"] { background: var(--ui-bg-tertiary); }')

  return rules.join('\n')
}

function apply() {
  let el = document.getElementById(STYLE_ID)

  if (!el) {
    el = document.createElement('style')
    el.id = STYLE_ID
    document.head.appendChild(el)
  }

  const css = buildCss($state.get(), $info.get())

  if (el.textContent !== css) el.textContent = css
}

/** ── 侧边栏扫描 / 自动展开 ─────────────────────────────────────────────── */

let observer = null
let watchedRoot = null
let timer = null
let poll = null
let autoExpandedCoreHidden = false
const clickGuard = new Map()

/** 同一个按钮 800ms 内只点一次，避免观察器触发回环。 */
function clickOnce(el) {
  if (!el || !el.isConnected) return

  const now = Date.now()
  const last = clickGuard.get(el) || 0

  if (now - last < 800) return

  clickGuard.set(el, now)

  try {
    el.click()
  } catch {
    /* 按钮已被移除 */
  }
}

function scan() {
  const root = document.querySelector('.portal-sidebar')

  if (!root) return

  const devices = []
  const agents = []

  for (const group of root.querySelectorAll('[data-slot="gateway-group"]')) {
    const heading = group.querySelector('[data-slot="gateway-heading"]')
    const device = heading && heading.getAttribute('aria-label')

    if (!device) continue

    devices.push(device)

    const labels = [...group.querySelectorAll('[data-slot="agent-group"]')]
      .map(el => el.getAttribute('aria-label'))
      .filter(Boolean)

    if (labels.length) knownByDevice.set(device, labels)

    for (const label of labels) agents.push({ label, device })
  }

  // 折叠的设备其下智能体没有挂载：把之前见过的补进来，面板仍能管理
  const seen = new Set(agents.map(a => a.label))
  const merged = [...agents]

  for (const device of devices) {
    for (const label of knownByDevice.get(device) || []) {
      if (!seen.has(label)) {
        seen.add(label)
        merged.push({ label, device })
      }
    }
  }

  const activeHeading = root.querySelector('[data-slot="agent-heading"][data-active-agent]')
  const activeGroup = activeHeading ? activeHeading.closest('[data-slot="agent-group"]') : null
  const activeAgent = activeGroup ? activeGroup.getAttribute('aria-label') : null
  const activeDevice =
    (activeGroup &&
      activeGroup.closest('[data-slot="gateway-group"]')?.querySelector('[data-slot="gateway-heading"]')?.getAttribute('aria-label')) ||
    root.querySelector('[data-slot="gateway-heading"][aria-current="true"]')?.getAttribute('aria-label') ||
    null

  // 应用自带的隐藏智能体：折叠时行不挂载，tick 会把折叠区点开，见 ensureCoreHiddenVisible
  const coreHidden = []

  for (const btn of root.querySelectorAll('.portal-hidden-agents .portal-hidden-show')) {
    const raw = btn.getAttribute('aria-label') || ''
    const i = raw.indexOf(': ')
    const label = i >= 0 ? raw.slice(i + 2) : raw

    if (label) coreHidden.push({ label })
  }

  const next = { ready: true, devices, agents: merged, activeAgent, activeDevice, coreHidden }

  if (JSON.stringify($info.get()) !== JSON.stringify(next)) $info.set(next)
}

/** 应用自带的隐藏智能体折叠区默认是收起的：点开一次（面板靠这些行做恢复），
 *  整个区块仍被插件样式藏住，不影响侧边栏观感。 */
function ensureCoreHiddenVisible() {
  const head = document.querySelector('.portal-hidden-agents .portal-hidden-heading')

  if (!head) return
  if (document.querySelector('.portal-hidden-agents .portal-hidden-row')) return

  if (head.getAttribute('aria-expanded') === 'false') {
    autoExpandedCoreHidden = true
    clickOnce(head)
  }
}

/** 扁平模式：设备折叠时其下智能体不挂载 → 展开所有设备；所选智能体若折叠 → 展开它。 */
function expandForFlat() {
  const st = $state.get()

  if (!st.flatMode) return

  const root = document.querySelector('.portal-sidebar')

  if (!root) return

  for (const btn of root.querySelectorAll('[data-slot="gateway-heading"] .portal-machine-row[aria-expanded="false"]')) {
    clickOnce(btn)
  }

  const target = effectiveTarget(st, $info.get())

  if (!target) return

  const group = [...root.querySelectorAll('[data-slot="agent-group"]')].find(
    el => el.getAttribute('aria-label') === target
  )

  if (!group) return

  const collapse = group.querySelector('.portal-agent-collapse[aria-expanded="false"]')

  if (collapse) clickOnce(collapse)
}

function tick() {
  ensureCoreHiddenVisible()
  scan()
  expandForFlat()
  apply()
}

function schedule(delay = 120) {
  if (timer) return

  timer = setTimeout(() => {
    timer = null
    tick()
  }, delay)
}

function attachObserver() {
  const root = document.querySelector('.portal-sidebar')

  if (!root) return

  if (root === watchedRoot) return

  if (observer) observer.disconnect()

  watchedRoot = root
  observer = new MutationObserver(() => schedule(150))
  observer.observe(root, {
    attributeFilter: ['aria-label', 'data-active-agent', 'aria-current', 'aria-expanded', 'data-slot', 'class'],
    attributes: true,
    childList: true,
    subtree: true
  })
  schedule(0)
}

/** ── 面板操作 ──────────────────────────────────────────────────────────── */

function toggleHideDevice(device, hide) {
  const st = $state.get()
  const next = hide
    ? [...new Set([...st.hiddenDevices, device])]
    : st.hiddenDevices.filter(item => item !== device)

  updateState({ hiddenDevices: next })

  if (hide && $info.get().activeDevice === device) {
    host.notify({
      kind: 'warning',
      message: `正在使用的设备「${device}」已隐藏：侧边栏将不再显示它。可在「侧栏精简」面板重新显示。`,
      durationMs: 7000
    })
  }
}

function toggleHideAgent(label, hide) {
  const st = $state.get()
  const next = hide
    ? [...new Set([...st.hiddenAgents, label])]
    : st.hiddenAgents.filter(item => item !== label)

  updateState({ hiddenAgents: next })

  const info = $info.get()

  if (hide && info.activeAgent === label) {
    const device = info.agents.find(a => a.label === label)?.device || info.activeDevice
    const name = nameOf(label, device)

    host.notify({
      kind: 'warning',
      message: `正在使用的智能体「${name}」已隐藏：侧边栏将不再显示它。可在「侧栏精简」面板重新显示。`,
      durationMs: 7000
    })
  }
}

function restoreCoreHidden(label) {
  const root = document.querySelector('.portal-sidebar') || document
  const buttons = [...root.querySelectorAll('.portal-hidden-agents .portal-hidden-show')]
  const btn = buttons.find(b => {
    const raw = b.getAttribute('aria-label') || ''
    const i = raw.indexOf(': ')

    return (i >= 0 ? raw.slice(i + 2) : raw) === label
  })

  if (btn) btn.click()
}

/** ── 状态栏 chip ──────────────────────────────────────────────────────── */

class ChipBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { error: null }
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  render() {
    if (this.state.error) {
      return jsx('span', {
        className: 'inline-flex items-center px-1.5 text-[0.6875rem] text-(--ui-text-tertiary)',
        title: `sidebar-lite: ${this.state.error.message}`,
        children: '侧栏精简'
      })
    }

    return this.props.children
  }
}

function Chip() {
  const [open, setOpen] = useState(false)

  return jsxs(Popover, {
    open,
    onOpenChange: setOpen,
    children: [
      jsx(PopoverTrigger, {
        asChild: true,
        children: jsxs('button', {
          type: 'button',
          title: '侧栏精简 — 隐藏设备/智能体，扁平化对话列表',
          'aria-label': '侧栏精简',
          className: cn(
            'inline-flex h-full items-center gap-1.5 px-1.5 text-[0.6875rem] transition-colors',
            'hover:bg-(--chrome-action-hover) hover:text-foreground',
            open && 'text-foreground'
          ),
          children: [
            jsx(icons.PanelLeftIcon, { size: 12 }),
            jsx('span', { children: '侧栏精简' })
          ]
        })
      }),
      jsx(PopoverContent, {
        align: 'end',
        side: 'top',
        onFocusOutside: event => event.preventDefault(),
        style: {
          width: 392,
          maxHeight: 'var(--radix-popover-content-available-height, 78vh)',
          overflowY: 'auto'
        },
        children: jsx(Panel, {})
      })
    ]
  })
}

/** ── 管理面板 ──────────────────────────────────────────────────────────── */

function Panel() {
  const st = useValue($state)
  const info = useValue($info)
  const [, bump] = useState(0)

  // 面板开着时每 1.5 秒重读一次（设备/智能体可能刚加载出来；值不变时 atom 不通知）
  useEffect(() => {
    const timer = setInterval(() => {
      tick()
      bump(n => n + 1)
    }, 1500)

    return () => clearInterval(timer)
  }, [])

  const target = effectiveTarget(st, info)
  const targetDevice = target ? info.agents.find(a => a.label === target)?.device || splitAgent(target).gateway : null
  const targetName = target ? nameOf(target, targetDevice) : ''
  const warnings = []

  if (info.activeDevice && st.hiddenDevices.includes(info.activeDevice)) {
    warnings.push(`当前正在使用的设备「${info.activeDevice}」已隐藏，侧边栏不会再显示它（含其下所有智能体）。`)
  }

  if (info.activeAgent && st.hiddenAgents.includes(info.activeAgent)) {
    const device = info.agents.find(a => a.label === info.activeAgent)?.device || info.activeDevice
    warnings.push(`当前正在使用的智能体「${nameOf(info.activeAgent, device)}」已隐藏，侧边栏不会再显示它。`)
  }

  if (st.flatMode && st.selectedAgent) {
    const sel = st.selectedAgent

    if (st.hiddenAgents.includes(sel)) {
      warnings.push(`扁平模式所选的智能体「${nameOf(sel, targetDevice)}」已被隐藏，侧边栏里不会显示它的对话。`)
    } else if (targetDevice && st.hiddenDevices.includes(targetDevice)) {
      warnings.push(`扁平模式所选的智能体位于已隐藏的设备「${targetDevice}」下，侧边栏里不会显示它。`)
    }

    if (info.ready && !info.agents.some(a => a.label === sel)) {
      warnings.push(`侧边栏里找不到所选智能体「${nameOf(sel, targetDevice)}」，请在下方重新点选。`)
    }
  }

  const deviceLabels = [...new Set([...info.devices, ...st.hiddenDevices])]

  const agentsOf = device => {
    const fromInfo = info.agents.filter(a => a.device === device).map(a => a.label)
    const cached = knownByDevice.get(device) || []

    return [...new Set([...fromInfo, ...cached])]
  }

  const anyHidden = st.hiddenDevices.length + st.hiddenAgents.length > 0

  return jsxs('div', {
    className: 'flex flex-col gap-3 p-3',
    children: [
      jsxs('div', {
        className: 'flex items-center gap-2',
        children: [
          jsx(icons.PanelLeftIcon, { size: 14, style: { color: 'var(--ui-text-secondary)' } }),
          jsx('span', { className: 'text-xs font-medium', children: '侧栏精简' }),
          jsx('span', {
            className: 'ml-auto text-[0.625rem]',
            style: { color: 'var(--ui-text-quaternary)' },
            children: `${info.devices.length} 台设备 · ${info.agents.length} 个智能体`
          }),
          anyHidden
            ? jsx(Button, {
                size: 'xs',
                variant: 'ghost',
                onClick: () => updateState({ hiddenDevices: [], hiddenAgents: [] }),
                children: '全部显示'
              })
            : null
        ]
      }),

      // 明显提示：隐藏了当前正在用的 / 扁平模式所选被隐藏
      ...warnings.map(w =>
        jsx(
          'div',
          {
            className: 'rounded-md border p-2 text-[0.6875rem] leading-snug',
            style: {
              borderColor: 'var(--ui-orange, var(--ui-stroke-secondary))',
              color: 'var(--ui-orange, var(--ui-text-secondary))'
            },
            children: `⚠ ${w}`
          },
          w
        )
      ),

      // 扁平模式开关
      jsxs('div', {
        className: 'flex items-center gap-2 rounded-md border p-2',
        style: { borderColor: 'var(--ui-stroke-secondary)' },
        children: [
          jsxs('div', {
            className: 'flex min-w-0 flex-1 flex-col gap-0.5',
            children: [
              jsx('span', { className: 'text-xs', children: '扁平模式' }),
              jsx('span', {
                className: 'text-[0.625rem] leading-snug',
                style: { color: 'var(--ui-text-quaternary)' },
                children: '拉平「设备 → 智能体」两层，只显示所选智能体的对话；置顶与项目分组保留。'
              })
            ]
          }),
          jsx(Switch, {
            size: 'xs',
            checked: st.flatMode,
            onCheckedChange: value => updateState({ flatMode: value }),
            'aria-label': '扁平模式'
          })
        ]
      }),

      // 当前智能体
      jsxs('div', {
        className: 'flex flex-col gap-1',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx('span', {
                className: 'text-[0.6875rem] font-medium',
                style: { color: 'var(--ui-text-tertiary)' },
                children: '当前智能体（扁平模式显示）'
              }),
              st.selectedAgent
                ? jsx(Button, {
                    size: 'xs',
                    variant: 'ghost',
                    className: 'ml-auto',
                    onClick: () => updateState({ selectedAgent: null }),
                    children: '跟随当前对话'
                  })
                : jsx('span', {
                    className: 'ml-auto text-[0.625rem]',
                    style: { color: 'var(--ui-text-quaternary)' },
                    children: '跟随当前对话'
                  })
            ]
          }),
          jsx('div', {
            className: 'text-[0.625rem]',
            style: { color: 'var(--ui-text-quaternary)' },
            children: target ? `当前显示：${targetName}${st.selectedAgent ? '' : '（随打开的对话自动切换）'}` : '尚未选定'
          })
        ]
      }),

      // 设备与智能体列表
      jsxs('div', {
        className: 'flex flex-col gap-1.5',
        children: [
          jsxs('div', {
            className: 'flex items-center gap-2',
            children: [
              jsx('span', {
                className: 'text-[0.6875rem] font-medium',
                style: { color: 'var(--ui-text-tertiary)' },
                children: '设备与智能体'
              }),
              jsx('span', {
                className: 'ml-auto text-[0.625rem]',
                style: { color: 'var(--ui-text-quaternary)' },
                children: '点名称＝设为扁平目标 · 开关＝是否显示'
              })
            ]
          }),
          deviceLabels.length === 0
            ? jsx('div', {
                className: 'text-[0.6875rem]',
                style: { color: 'var(--ui-text-quaternary)' },
                children: info.ready
                  ? '侧边栏里没有发现设备分组（新版门户侧边栏可能未打开或还没有智能体）。'
                  : '正在读取侧边栏…'
              })
            : deviceLabels.map(device => {
                const hiddenDev = st.hiddenDevices.includes(device)
                const agents = agentsOf(device)

                return jsxs(
                  'div',
                  {
                    className: 'flex flex-col gap-0.5 rounded-md border p-1.5',
                    style: { borderColor: 'var(--ui-stroke-secondary)' },
                    children: [
                      jsxs('div', {
                        className: 'flex items-center gap-2 px-0.5',
                        children: [
                          jsx(icons.Monitor, {
                            size: 12,
                            style: { color: hiddenDev ? 'var(--ui-orange, var(--ui-text-tertiary))' : 'var(--ui-text-tertiary)' }
                          }),
                          jsx('span', {
                            className: 'min-w-0 flex-1 truncate text-xs',
                            style: { color: hiddenDev ? 'var(--ui-text-quaternary)' : 'var(--ui-text-secondary)' },
                            children: device
                          }),
                          jsx('span', {
                            className: 'shrink-0 text-[0.625rem]',
                            style: {
                              color: hiddenDev ? 'var(--ui-orange, var(--ui-text-quaternary))' : 'var(--ui-text-quaternary)'
                            },
                            children: hiddenDev ? '设备已隐藏' : agents.length ? `${agents.length} 个智能体` : '无智能体'
                          }),
                          jsx(Switch, {
                            size: 'xs',
                            checked: !hiddenDev,
                            onCheckedChange: value => toggleHideDevice(device, !value),
                            'aria-label': `在侧边栏显示设备 ${device}`
                          })
                        ]
                      }),
                      ...agents.map(label => {
                        const hidden = st.hiddenAgents.includes(label)
                        const selected = target === label
                        const name = nameOf(label, device)

                        return jsxs(
                          'div',
                          {
                            className: 'sidebar-lite-row flex items-center gap-2 rounded px-1 py-0.5',
                            'data-selected': selected ? 'true' : undefined,
                            children: [
                              jsxs('button', {
                                type: 'button',
                                title: '扁平模式下侧边栏只显示这个智能体的对话',
                                onClick: () =>
                                  updateState({
                                    selectedAgent: st.selectedAgent === label ? null : label
                                  }),
                                className: 'flex min-w-0 flex-1 items-center gap-1.5 text-left text-xs',
                                style: {
                                  background: 'transparent',
                                  border: 0,
                                  color: 'inherit',
                                  cursor: 'pointer',
                                  padding: 0
                                },
                                children: [
                                  jsx('span', {
                                    'aria-hidden': 'true',
                                    style: {
                                      color: selected ? 'var(--ui-accent)' : 'var(--ui-text-quaternary)'
                                    },
                                    children: selected ? '●' : '○'
                                  }),
                                  jsx('span', {
                                    className: 'truncate',
                                    style: {
                                      color: hidden ? 'var(--ui-text-quaternary)' : 'var(--ui-text-secondary)',
                                      textDecoration: hidden ? 'line-through' : 'none'
                                    },
                                    children: name
                                  })
                                ]
                              }),
                              hidden
                                ? jsx('span', {
                                    className: 'shrink-0 text-[0.625rem]',
                                    style: { color: 'var(--ui-text-quaternary)' },
                                    children: '已隐藏'
                                  })
                                : null,
                              jsx(Switch, {
                                size: 'xs',
                                checked: !hidden,
                                onCheckedChange: value => toggleHideAgent(label, !value),
                                'aria-label': `在侧边栏显示智能体 ${name}`
                              })
                            ]
                          },
                          label
                        )
                      })
                    ]
                  },
                  device
                )
              })
        ]
      }),

      // 应用自带的隐藏智能体（折叠区被插件藏掉了，在这里恢复）
      info.coreHidden.length > 0
        ? jsxs('div', {
            className: 'flex flex-col gap-1 border-t pt-2',
            style: { borderColor: 'var(--ui-stroke-secondary)' },
            children: [
              jsx('span', {
                className: 'text-[0.6875rem] font-medium',
                style: { color: 'var(--ui-text-tertiary)' },
                children: `应用自带的隐藏智能体（${info.coreHidden.length}）`
              }),
              ...info.coreHidden.map(item =>
                jsxs(
                  'div',
                  {
                    className: 'flex items-center gap-2 px-0.5 text-xs',
                    children: [
                      jsx('span', {
                        className: 'min-w-0 flex-1 truncate',
                        style: { color: 'var(--ui-text-secondary)' },
                        children: item.label
                      }),
                      jsx(Button, {
                        size: 'xs',
                        variant: 'ghost',
                        onClick: () => restoreCoreHidden(item.label),
                        children: '显示'
                      })
                    ]
                  },
                  item.label
                )
              )
            ]
          })
        : null,

      jsx('div', {
        className: 'text-[0.625rem] leading-relaxed',
        style: { color: 'var(--ui-text-quaternary)' },
        children:
          '隐藏只影响对话侧边栏的显示，不删除会话、不影响后台运行。设置保存在本插件里；状态栏右键可隐藏本入口。'
      })
    ].filter(Boolean)
  })
}

export default {
  id: ID,
  name: '侧栏精简',
  description: '状态栏入口：隐藏设备/智能体，扁平化只显示所选智能体的对话列表',
  register(ctx) {
    pluginCtx = ctx
    $state.set(readState())
    $info.set({
      ready: false,
      devices: [],
      agents: [],
      activeAgent: null,
      activeDevice: null,
      coreHidden: []
    })
    knownByDevice.clear()
    apply()

    attachObserver()
    poll = setInterval(() => {
      attachObserver()
      tick()
    }, 1500)
    tick()

    // 状态栏入口：data 型 + toggleLabel，才进状态栏右键「显示/隐藏」清单
    ctx.register({
      id: 'chip',
      area: 'statusBar.right',
      order: 125,
      data: {
        id: `${ID}:chip`,
        render: () => jsx(ChipBoundary, { children: jsx(Chip, {}) }),
        toggleLabel: '侧栏精简'
      }
    })

    ctx.onDispose(() => {
      clearInterval(poll)
      poll = null
      clearTimeout(timer)
      timer = null
      if (observer) observer.disconnect()
      observer = null
      watchedRoot = null
      document.getElementById(STYLE_ID)?.remove()

      // 把扫描时点开的「已隐藏的智能体」折叠区收回（仅当是本插件点开的）
      if (autoExpandedCoreHidden) {
        const head = document.querySelector('.portal-hidden-agents .portal-hidden-heading')

        if (head && head.getAttribute('aria-expanded') === 'true') {
          try {
            head.click()
          } catch {
            /* 忽略 */
          }
        }

        autoExpandedCoreHidden = false
      }

      if (pluginCtx === ctx) pluginCtx = null
    })
  }
}
