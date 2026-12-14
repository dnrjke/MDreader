import { t } from './i18n.js'

export const REFERENCE_WIDTH = 980
export const DEFAULT_RAIL_WIDTH = 280
const MIN_COLUMN = 260
const MIN_RAIL = 220
const MAX_RAIL = 520
const LAYOUT_KEY = 'mdreader.layout'
const SNAP_IN = 14
const SNAP_OUT = 32

function clamp(value, min, max) {
  if (Number.isNaN(value)) return min
  return Math.min(max, Math.max(min, value))
}

function defaultLayout() {
  return {
    railSide: 'left',
    railWidth: DEFAULT_RAIL_WIDTH,
    columnWidth: REFERENCE_WIDTH,
    columnAnchor: 0.5,
    railOpen: true,
  }
}

export function loadLayout() {
  try {
    const raw = JSON.parse(localStorage.getItem(LAYOUT_KEY) || 'null')
    if (!raw || typeof raw !== 'object') return defaultLayout()
    return {
      railSide: raw.railSide === 'right' ? 'right' : 'left',
      railWidth: clamp(Number(raw.railWidth) || DEFAULT_RAIL_WIDTH, MIN_RAIL, MAX_RAIL),
      columnWidth: clamp(Number(raw.columnWidth) || REFERENCE_WIDTH, MIN_COLUMN, 4000),
      columnAnchor: clamp(Number(raw.columnAnchor), 0, 1),
      railOpen: raw.railOpen !== false,
    }
  } catch {
    return defaultLayout()
  }
}

export function saveLayout(layout) {
  localStorage.setItem(LAYOUT_KEY, JSON.stringify({
    railSide: layout.railSide,
    railWidth: Math.round(layout.railWidth),
    columnWidth: Math.round(layout.columnWidth),
    columnAnchor: Math.round(layout.columnAnchor * 1000) / 1000,
    railOpen: layout.railOpen !== false,
  }))
}

export function mountLayout(els, initial) {
  const layout = { ...initial }
  let widthLock = null
  let moveLock = null

  function moveName(id) {
    if (id === 'start') return t('sideLeft')
    if (id === 'end') return t('sideRight')
    if (id === 'center') return t('sideCenter')
    return t('position')
  }

  function stageWidth() {
    return els.stage.clientWidth
  }

  function metrics() {
    const stageW = stageWidth()
    const minW = Math.min(MIN_COLUMN, stageW)
    const width = clamp(layout.columnWidth, minW, stageW || minW)
    const free = Math.max(0, stageW - width)
    const left = free * clamp(layout.columnAnchor, 0, 1)
    return { stageW, minW, width, free, left }
  }

  function railMax() {
    return Math.min(MAX_RAIL, Math.max(MIN_RAIL, window.innerWidth - 360))
  }

  function apply() {
    document.documentElement.dataset.rail = layout.railSide
    document.documentElement.dataset.railOpen = layout.railOpen ? 'true' : 'false'
    document.documentElement.style.setProperty('--rail-width', `${layout.railWidth}px`)
    els.rail.style.width = `${Math.round(layout.railWidth)}px`
    els.railResizer.setAttribute('aria-valuenow', String(Math.round(layout.railWidth)))
    els.railResizer.setAttribute('aria-valuemax', String(railMax()))
  }

  function columnBox() {
    const { width, left, stageW } = metrics()
    return { width, x: left, stageW }
  }

  function toggleRail() {
    layout.railOpen = !layout.railOpen
    apply()
    commit()
  }

  function commit() {
    saveLayout(layout)
  }

  function showFloater(x, y, text) {
    els.floater.hidden = false
    els.floater.textContent = text
    const pad = 8
    els.floater.style.left = '0px'
    els.floater.style.top = '0px'
    const rect = els.floater.getBoundingClientRect()
    els.floater.style.left = `${clamp(x + 14, pad, window.innerWidth - rect.width - pad)}px`
    els.floater.style.top = `${clamp(y + 16, pad, window.innerHeight - rect.height - pad)}px`
  }

  function hideChrome() {
    els.floater.hidden = true
    els.guides.hidden = true
    els.dockGuide.hidden = true
    for (const guide of els.guides.querySelectorAll('[data-guide]')) guide.classList.remove('on')
  }

  function snapWidth(raw, stageW, minW) {
    const targets = [
      { id: 'ref', value: REFERENCE_WIDTH, label: `${REFERENCE_WIDTH} · ${t('defaultWidth')}` },
      { id: 'fill', value: stageW, label: t('fullWidth') },
    ].filter((target) => target.value >= minW - 0.5 && target.value <= stageW + 0.5)
    if (widthLock) {
      const held = targets.find((target) => target.id === widthLock)
      if (held && Math.abs(raw - held.value) <= SNAP_OUT) return held
      widthLock = null
    }
    for (const target of targets) {
      if (Math.abs(raw - target.value) <= SNAP_IN) {
        widthLock = target.id
        return target
      }
    }
    return { id: null, value: raw, label: `${Math.round(raw)}` }
  }

  function placeGuides(active) {
    const rect = els.stage.getBoundingClientRect()
    const left = rect.left + els.stage.clientLeft
    const width = els.stage.clientWidth
    const points = { start: left, center: left + width / 2, end: left + width }
    els.guides.hidden = false
    for (const guide of els.guides.querySelectorAll('[data-guide]')) {
      guide.style.left = `${points[guide.dataset.guide]}px`
      guide.style.top = `${rect.top}px`
      guide.style.height = `${rect.height}px`
      guide.classList.toggle('on', guide.dataset.guide === active)
    }
  }

  function snapMove(left, free) {
    if (free <= 0) return { left: 0, guide: null }
    const targets = [
      { id: 'start', left: 0 },
      { id: 'center', left: free / 2 },
      { id: 'end', left: free },
    ]
    if (moveLock) {
      const held = targets.find((target) => target.id === moveLock)
      if (held && Math.abs(left - held.left) <= SNAP_OUT) return { left: held.left, guide: held.id }
      moveLock = null
    }
    for (const target of targets) {
      if (Math.abs(left - target.left) <= SNAP_IN) {
        moveLock = target.id
        return { left: target.left, guide: target.id }
      }
    }
    return { left, guide: null }
  }

  function bindDrag(target, handlers) {
      target.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return
      if (handlers.allow && !handlers.allow(event)) return
      event.preventDefault()
      target.focus({ preventScroll: true })
      try { target.setPointerCapture(event.pointerId) } catch { /* 캡처할 포인터가 없을 수 있습니다. */ }
      const session = handlers.start(event)
      let dragging = false
      let ended = false
      const move = (ev) => {
        if (ev.pointerId !== event.pointerId) return
        if (!dragging) {
          if (Math.hypot(ev.clientX - event.clientX, ev.clientY - event.clientY) < 3) return
          dragging = true
          document.body.classList.add('is-dragging')
          target.classList.add('dragging')
        }
        handlers.move(ev, session)
      }
      const up = (ev) => {
        if (ended || ev.pointerId !== event.pointerId) return
        ended = true
        window.removeEventListener('pointermove', move)
        window.removeEventListener('pointerup', up)
        window.removeEventListener('pointercancel', up)
        document.body.classList.remove('is-dragging')
        target.classList.remove('dragging')
        if (dragging) handlers.end(ev, session)
      }
      window.addEventListener('pointermove', move)
      window.addEventListener('pointerup', up)
      window.addEventListener('pointercancel', up)
    })
    target.addEventListener('dblclick', (event) => {
      event.preventDefault()
      handlers.double()
    })
    target.addEventListener('keydown', (event) => {
      if (handlers.key(event)) event.preventDefault()
    })
  }

  function nudge(event, onStep, onHome) {
    const step = event.shiftKey ? 80 : 24
    if (event.key === 'ArrowLeft') {
      onStep(-step)
      return true
    }
    if (event.key === 'ArrowRight') {
      onStep(step)
      return true
    }
    if (event.key === 'Home') {
      onHome()
      return true
    }
    return false
  }

  function resetColumn() {
    layout.columnAnchor = 0.5
    layout.columnWidth = REFERENCE_WIDTH
    commit()
  }

  function snapPosition(left, width, stageW) {
    const free = Math.max(0, stageW - width)
    const snapped = snapMove(clamp(left, 0, free), free)
    const anchor = free === 0 ? 0.5 : snapped.left / free
    return { anchor, guide: snapped.guide, label: moveName(snapped.guide) }
  }

  function snapEdge(edge, start, clientX, stageW) {
    const delta = clientX - start.originX
    const raw = edge === 'e' ? start.width + delta : start.width - delta
    const minW = Math.min(MIN_COLUMN, stageW || MIN_COLUMN)
    const snapped = snapWidth(raw, stageW || minW, minW)
    let width
    let x
    if (edge === 'e') {
      const maxWidth = Math.max(minW, (stageW || minW) - start.left)
      width = clamp(snapped.value, minW, maxWidth)
      x = Math.min(start.left, Math.max(0, (stageW || width) - width))
    } else {
      const startRight = start.left + start.width
      const maxWidth = Math.max(minW, startRight)
      width = clamp(snapped.value, minW, Math.min(stageW || startRight, maxWidth))
      x = Math.max(0, startRight - width)
    }
    const free = Math.max(0, (stageW || width) - width)
    const anchor = free === 0 ? 0.5 : x / free
    const label = Math.round(width) === Math.round(snapped.value)
      ? snapped.label
      : `${Math.round(width)}`
    return { width, anchor, label }
  }

  function endGesture() {
    widthLock = null
    moveLock = null
    hideChrome()
  }

  bindDrag(els.railResizer, {
    start: (event) => ({ originX: event.clientX, width: layout.railWidth }),
    move: (event, start) => {
      const sign = layout.railSide === 'left' ? 1 : -1
      layout.railWidth = clamp(start.width + (event.clientX - start.originX) * sign, MIN_RAIL, railMax())
      apply()
      showFloater(event.clientX, event.clientY, `${Math.round(layout.railWidth)}`)
    },
    end: () => {
      hideChrome()
      commit()
    },
    double: () => {
      layout.railWidth = DEFAULT_RAIL_WIDTH
      apply()
      commit()
    },
    key: (event) => nudge(event, (amount) => {
      layout.railWidth = clamp(layout.railWidth + amount, MIN_RAIL, railMax())
      apply()
      commit()
    }, () => {
      layout.railWidth = DEFAULT_RAIL_WIDTH
      apply()
      commit()
    }),
  })

  bindDrag(els.railGrip, {
    start: () => ({ side: layout.railSide }),
    move: (event) => {
      const side = event.clientX < window.innerWidth / 2 ? 'left' : 'right'
      els.dockGuide.hidden = false
      els.dockGuide.dataset.side = side
      els.dockGuide.classList.toggle('same', side === layout.railSide)
      showFloater(event.clientX, event.clientY, side === 'left' ? t('dockLeft') : t('dockRight'))
    },
    end: (event) => {
      const side = event.clientX < window.innerWidth / 2 ? 'left' : 'right'
      layout.railSide = side
      apply()
      hideChrome()
      commit()
    },
    double: () => {
      layout.railSide = layout.railSide === 'left' ? 'right' : 'left'
      apply()
      commit()
    },
    key: (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'Home') {
        layout.railSide = 'left'
      } else if (event.key === 'ArrowRight' || event.key === 'End') {
        layout.railSide = 'right'
      } else {
        return false
      }
      apply()
      commit()
      return true
    },
  })

  function applyLayoutText() {
    els.railGrip.title = t('railGripTitle')
    els.railResizer.title = t('railResizerTitle')
    els.railGrip.setAttribute('aria-label', t('railGripAria'))
    els.railResizer.setAttribute('aria-label', t('railWidthAria'))
  }

  applyLayoutText()

  apply()
  document.documentElement.dataset.ready = '1'
  window.addEventListener('resize', apply)

  return {
    apply,
    layout,
    applyLayoutText,
    toggleRail,
    commit,
    columnBox,
    snapPosition,
    snapEdge,
    endGesture,
    resetColumn,
    showFloater,
    hideChrome,
    placeGuides,
  }
}
