import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import 'github-markdown-css/github-markdown.css'
import 'highlight.js/styles/github.css'
import './style.css'
import { createStore } from './store.js'
import {
  collectMarkdown,
  isMarkdown,
  fileHandleOf,
  readEntryFile,
  sameFile,
  sameFileFast,
} from './files.js'
import { createReader, setReaderFont, setReaderTheme } from './reader.js'
import { loadLayout, mountLayout } from './layout.js'
import { FONT_PRESETS, fontSample, presetById } from './fonts.js'
import { getLang, LANGS, loadLang, setLang, t } from './i18n.js'
import { listRuns } from './list-groups.js'

const $ = (id) => document.getElementById(id)

const els = {
  app: $('app'),
  rail: $('rail'),
  railGrip: $('rail-grip'),
  railResizer: $('rail-resizer'),
  stage: $('stage'),
  sheet: $('sheet'),
  content: $('content'),
  list: $('list'),
  listEmpty: $('list-empty'),
  guides: $('guides'),
  floater: $('floater'),
  dockGuide: $('dock-guide'),
  toast: $('toast'),
  toastMsg: $('toast-msg'),
  toastBtn: $('toast-btn'),
  pagerPrev: $('pager-prev'),
  pagerNext: $('pager-next'),
  fontPreset: $('font-preset'),
  fontCurrent: $('font-current'),
  fontMenu: $('font-menu'),
  perm: $('perm'),
  copyDocs: $('copy-docs'),
  clear: $('clear'),
  headNormal: $('head-normal'),
  headConfirm: $('head-confirm'),
  countPlaylist: $('count-playlist'),
  countFavorites: $('count-favorites'),
  tabPlaylist: $('tab-playlist'),
  tabFavorites: $('tab-favorites'),
  lang: $('lang'),
  theme: $('theme'),
  clearNote: $('clear-note'),
  fontKicker: $('font-kicker'),
  labelPlaylist: $('label-playlist'),
  labelFavorites: $('label-favorites'),
  permText: $('perm-text'),
}

if (window.chrome?.webview) document.documentElement.dataset.host = 'webview'

loadLang()
const layoutApi = mountLayout(els, loadLayout())

const store = createStore()
const SPLIT_MIN = 260
const STICK = 12

function panesFrom(raw, currentId) {
  const panes = []
  if (Array.isArray(raw.panes)) {
    for (const pane of raw.panes) {
      if (!pane || typeof pane !== 'object') continue
      const width = Number(pane.width)
      panes.push({
        id: typeof pane.id === 'string' ? pane.id : crypto.randomUUID(),
        entryId: typeof pane.entryId === 'string' ? pane.entryId : null,
        width: width >= SPLIT_MIN ? width : 0,
        x: Number.isFinite(pane.x) ? Number(pane.x) : null,
      })
    }
  }
  if (!panes.length) panes.push({ id: crypto.randomUUID(), entryId: currentId, width: 0, x: null })
  let activePaneId = typeof raw.activePaneId === 'string' ? raw.activePaneId : panes[0].id
  if (!panes.some((pane) => pane.id === activePaneId)) activePaneId = panes[0].id
  return { panes, activePaneId }
}

function blankTab(raw = {}) {
  const seen = {}
  if (raw.seen && typeof raw.seen === 'object') {
    for (const [id, paths] of Object.entries(raw.seen)) {
      if (Array.isArray(paths)) seen[id] = paths.filter((path) => typeof path === 'string')
    }
  }
  const currentId = typeof raw.currentId === 'string' ? raw.currentId : null
  const { panes, activePaneId } = panesFrom(raw, currentId)
  const activeEntry = panes.find((pane) => pane.id === activePaneId)?.entryId ?? currentId
  return {
    id: typeof raw.id === 'string' ? raw.id : crypto.randomUUID(),
    name: typeof raw.name === 'string' ? raw.name : '',
    nameLocked: Boolean(raw.nameLocked),
    playlist: Array.isArray(raw.playlist) ? raw.playlist.filter((id) => typeof id === 'string') : [],
    selectedId: typeof raw.selectedId === 'string' ? raw.selectedId : activeEntry,
    currentId: activeEntry,
    panes,
    activePaneId,
    mode: raw.mode === 'favorites' ? 'favorites' : 'playlist',
    scroll: raw.scroll && typeof raw.scroll === 'object' ? { ...raw.scroll } : {},
    favoriteScroll: raw.favoriteScroll && typeof raw.favoriteScroll === 'object' ? { ...raw.favoriteScroll } : {},
    seen,
  }
}

let active = blankTab()
const state = {
  entries: new Map(),
  roots: new Map(),
  favorites: [],
  tabs: [active],
  activeTabId: active.id,
  get playlist() { return active.playlist },
  set playlist(value) { active.playlist = value },
  get currentId() { return active.currentId },
  set currentId(value) {
    active.currentId = value
    if (active.mode !== 'favorites') active.selectedId = value
    const pane = active.panes?.find((item) => item.id === active.activePaneId)
    if (pane) pane.entryId = value
  },
  get mode() { return active.mode },
  set mode(value) { active.mode = value === 'favorites' ? 'favorites' : 'playlist' },
  get scroll() { return active.mode === 'favorites' ? active.favoriteScroll : active.scroll },
  set scroll(value) {
    if (active.mode === 'favorites') active.favoriteScroll = value
    else active.scroll = value
  },
  get seen() { return active.seen },
  set seen(value) { active.seen = value },
}

const fresh = new Set()
const paneViews = new Map()
const paneEpoch = new Map()
const userScrolledPanes = new Set()
let openToken = 0
let listToken = 0
let undo = null
let toastTimer = 0
let confirmTimer = 0
let saveChain = Promise.resolve()
let pendingHandles = []

function activePane() {
  return active.panes.find((pane) => pane.id === active.activePaneId) || active.panes[0]
}

function activeView() {
  return paneViews.get(active.activePaneId) || paneViews.values().next().value
}

function makePill() {
  const pill = document.createElement('div')
  pill.className = 'move-pill column-pill'
  pill.tabIndex = 0
  const title = document.createElement('span')
  title.className = 'pill-title'
  title.hidden = true
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'pill-x'
  close.hidden = true
  close.textContent = '×'
  pill.append(title, close)
  return pill
}

function createSheet() {
  const sheet = document.createElement('article')
  sheet.className = 'sheet'
  const grip = document.createElement('div')
  grip.className = 'grip-bar'
  grip.append(makePill())
  const west = document.createElement('div')
  west.className = 'pane-edge w'
  const east = document.createElement('div')
  east.className = 'pane-edge e'
  const scroller = document.createElement('div')
  scroller.className = 'pane-scroll'
  const content = document.createElement('div')
  content.className = 'markdown-body'
  scroller.append(content)
  sheet.append(grip, west, east, scroller)
  mountOverlayScroll(scroller, sheet, 'y')
  return sheet
}

function mountOverlayScroll(scroller, frame, axis) {
  if (!scroller || !frame) return
  const mark = axis === 'x' ? 'overlayX' : 'overlayY'
  if (scroller.dataset[mark]) return
  scroller.dataset[mark] = '1'
  const thumb = document.createElement('div')
  thumb.className = axis === 'x' ? 'overlay-thumb x' : 'overlay-thumb'
  thumb.setAttribute('aria-hidden', 'true')
  frame.append(thumb)
  let timer = 0
  const place = (reveal) => {
    const frameRect = frame.getBoundingClientRect()
    const box = scroller.getBoundingClientRect()
    const span = axis === 'x' ? scroller.clientWidth : scroller.clientHeight
    const full = axis === 'x' ? scroller.scrollWidth : scroller.scrollHeight
    const overflow = full - span
    if (overflow <= 1 || span <= 0) {
      thumb.classList.remove('is-on')
      return
    }
    const thumbSpan = Math.max(32, span * (span / full))
    const travel = Math.max(0, span - thumbSpan)
    const progress = (axis === 'x' ? scroller.scrollLeft : scroller.scrollTop) / overflow
    if (axis === 'x') {
      const left = (box.left - frameRect.left) + progress * travel
      thumb.style.width = `${thumbSpan}px`
      thumb.style.left = `${left}px`
      thumb.style.bottom = `${Math.max(3, frameRect.bottom - box.bottom + 3)}px`
    } else {
      const top = (box.top - frameRect.top) + progress * travel
      thumb.style.height = `${thumbSpan}px`
      thumb.style.top = `${top}px`
      thumb.style.right = `${Math.max(3, frameRect.right - box.right + 3)}px`
    }
    if (!reveal) return
    thumb.classList.add('is-on')
    clearTimeout(timer)
    timer = setTimeout(() => thumb.classList.remove('is-on'), 720)
  }
  scroller.addEventListener('scroll', () => place(true), { passive: true })
  const observer = new ResizeObserver(() => place(false))
  observer.observe(scroller)
  if (scroller.firstElementChild) observer.observe(scroller.firstElementChild)
}

function bindView(sheet, paneId) {
  const current = paneViews.get(paneId)
  const content = sheet.querySelector('.markdown-body')
  if (current && current.content === content) {
    current.sheet = sheet
    current.scroller = sheet.querySelector('.pane-scroll')
    return current
  }
  const reader = createReader(content, {
    roots: state.roots,
    onMarkdownLink: (path) => openRelative(path, paneId),
  })
  const view = { reader, content, scroller: sheet.querySelector('.pane-scroll'), sheet }
  paneViews.set(paneId, view)
  return view
}

function readingWidth() {
  const saved = Number(layoutApi.layout.columnWidth)
  return saved >= SPLIT_MIN ? saved : 980
}

function stageWidth() {
  return Math.max(0, els.stage.clientWidth)
}

function placeSingle(pane) {
  const box = layoutApi.columnBox()
  pane.width = box.width
  pane.x = box.x
}

function adoptSingle(pane) {
  const stageW = stageWidth()
  const width = pane.width >= SPLIT_MIN ? pane.width : readingWidth()
  const free = Math.max(0, stageW - width)
  const x = typeof pane.x === 'number' ? pane.x : free * layoutApi.layout.columnAnchor
  const fills = stageW > 0 && width >= stageW - 1
  if (!fills) layoutApi.layout.columnWidth = width
  layoutApi.layout.columnAnchor = free === 0 ? layoutApi.layout.columnAnchor : Math.min(1, Math.max(0, x / free))
  layoutApi.commit()
}

function seatPanes() {
  const base = readingWidth()
  for (const pane of active.panes) {
    if (!(pane.width > 0)) pane.width = base
  }
  if (active.panes.length < 2) return
  let cursor = active.panes.reduce((max, pane) => (
    typeof pane.x === 'number' ? Math.max(max, pane.x + pane.width) : max
  ), 0)
  for (const pane of active.panes) {
    if (typeof pane.x === 'number') continue
    pane.x = cursor
    cursor += pane.width
  }
}

function joinedPairs() {
  const list = [...active.panes].filter((pane) => typeof pane.x === 'number').sort((a, b) => a.x - b.x)
  const pairs = []
  for (let i = 0; i < list.length - 1; i += 1) {
    if (Math.abs(list[i].x + list[i].width - list[i + 1].x) <= 1) pairs.push([list[i], list[i + 1]])
  }
  return pairs
}

function stickPane(pane) {
  for (const other of active.panes) {
    if (other.id === pane.id || typeof other.x !== 'number') continue
    if (Math.abs(pane.x - (other.x + other.width)) <= STICK) pane.x = other.x + other.width
    if (Math.abs(pane.x + pane.width - other.x) <= STICK) pane.x = other.x - pane.width
  }
}

function layoutFrames() {
  const focus = immersedPane()
  if (!focus && active.panes.length === 1) placeSingle(active.panes[0])
  let right = 0
  const joins = focus ? [] : joinedPairs()
  const hidden = new Set()
  for (const [left, next] of joins) {
    hidden.add(`${left.id}:e`)
    hidden.add(`${next.id}:w`)
  }
  for (const pane of active.panes) {
    const sheet = els.stage.querySelector(`.sheet[data-pane="${pane.id}"]`)
    if (!sheet) continue
    const parked = Boolean(focus && pane.id !== focus.id)
    sheet.classList.toggle('is-immersed', pane.id === immersedId)
    sheet.classList.toggle('is-parked', parked)
    if (parked) continue
    sheet.style.position = 'absolute'
    sheet.style.left = `${Math.round(pane.x)}px`
    sheet.style.top = '0'
    sheet.style.height = '100%'
    sheet.style.width = `${Math.round(pane.width)}px`
    sheet.style.marginLeft = '0'
    sheet.style.flex = 'none'
    right = Math.max(right, pane.x + pane.width)
    const west = sheet.querySelector('.pane-edge.w')
    const east = sheet.querySelector('.pane-edge.e')
    if (west) west.hidden = hidden.has(`${pane.id}:w`)
    if (east) east.hidden = hidden.has(`${pane.id}:e`)
  }
  let span = els.stage.querySelector('.pane-span')
  if (!span) {
    span = document.createElement('div')
    span.className = 'pane-span'
    els.stage.prepend(span)
  }
  span.style.width = `${Math.round(Math.max(right, els.stage.clientWidth))}px`
  els.stage.querySelectorAll('.pane-join').forEach((node) => node.remove())
  for (const [left, next] of joins) {
    const bar = document.createElement('div')
    bar.className = 'pane-join'
    bar.dataset.left = left.id
    bar.dataset.right = next.id
    bar.style.left = `${Math.round(left.x + left.width - 6)}px`
    els.stage.append(bar)
  }
  placeDocScroll()
}

let docScrollTimer = 0

function placeDocScroll(reveal) {
  const bar = $('doc-scroll')
  const thumb = $('doc-scroll-thumb')
  const stage = els.stage
  if (!bar || !thumb || !stage) return
  const span = stage.clientWidth
  const full = stage.scrollWidth
  const overflow = full - span
  if (overflow <= 1 || span <= 0) {
    bar.classList.remove('is-on')
    return
  }
  const track = bar.clientWidth || Math.max(0, span - 16)
  const thumbSpan = Math.max(32, Math.min(track, track * (span / full)))
  const travel = Math.max(0, track - thumbSpan)
  const progress = Math.min(1, Math.max(0, stage.scrollLeft / overflow))
  thumb.style.width = `${thumbSpan}px`
  thumb.style.transform = `translateX(${progress * travel}px)`
  if (reveal !== true) return
  bar.classList.add('is-on')
  clearTimeout(docScrollTimer)
  docScrollTimer = setTimeout(() => bar.classList.remove('is-on'), 720)
}

let immersedId = null
let immerseBackup = null
let pillMenuPane = null
let readMenuPane = null

function immersedPane() {
  return immersedId ? active.panes.find((pane) => pane.id === immersedId) : null
}

function restoreImmerseGeometry() {
  const backup = immerseBackup
  if (!backup) return null
  const pane = active.panes.find((item) => item.id === backup.id)
  if (pane) {
    pane.x = backup.x
    pane.width = backup.width
  }
  immerseBackup = null
  return backup
}

function endImmersion() {
  const backup = restoreImmerseGeometry()
  immersedId = null
  document.documentElement.classList.remove('is-immersed')
  syncPanes()
  if (backup && typeof backup.scrollLeft === 'number') els.stage.scrollLeft = backup.scrollLeft
  renderList()
  saveLists()
}

function toggleImmersion(paneId) {
  const pane = active.panes.find((item) => item.id === paneId)
  if (!pane) return
  if (immersedId === paneId) {
    endImmersion()
    return
  }
  if (immerseBackup && immerseBackup.id !== pane.id) restoreImmerseGeometry()
  const sheet = els.stage.querySelector(`.sheet[data-pane="${pane.id}"]`)
  const screenLeft = sheet ? sheet.getBoundingClientRect().left : null
  if (!immerseBackup) {
    immerseBackup = { id: pane.id, x: pane.x, width: pane.width, scrollLeft: els.stage.scrollLeft }
  }
  immersedId = pane.id
  active.activePaneId = pane.id
  active.currentId = pane.entryId || null
  document.documentElement.classList.add('is-immersed')
  if (screenLeft != null) pane.x = screenLeft - els.stage.getBoundingClientRect().left
  syncPanes()
  els.stage.scrollLeft = 0
  renderList()
  saveLists()
}

function oneHeadingBand(scope) {
  const body = scope.querySelector?.('.markdown-body')
  const fontSize = body ? parseFloat(getComputedStyle(body).fontSize) || 16 : 16
  const padTop = body ? parseFloat(getComputedStyle(body).paddingTop) || 0 : 0
  const line = fontSize * 2 * 1.25
  const under = fontSize * 0.6 + 1
  return padTop + line + under
}

function titleScrollBottom(clientX) {
  const sheets = [...els.stage.querySelectorAll('.sheet')].filter((item) => !item.classList.contains('is-parked'))
  const sheet = sheets.find((item) => {
    const box = item.getBoundingClientRect()
    return clientX >= box.left && clientX <= box.right
  })
  const scope = sheet || els.stage
  return scope.getBoundingClientRect().top + oneHeadingBand(scope)
}

function bindDocScroll() {
  const bar = $('doc-scroll')
  const stage = els.stage
  const wrap = $('stage-wrap')
  if (!bar || !stage || !wrap || bar.dataset.bound) return
  bar.dataset.bound = '1'
  wrap.addEventListener('wheel', (event) => {
    if (event.ctrlKey) return
    const overflow = stage.scrollWidth - stage.clientWidth
    if (overflow <= 1) return
    const box = stage.getBoundingClientRect()
    if (event.clientX < box.left || event.clientX > box.right) return
    if (event.clientY < box.top || event.clientY >= titleScrollBottom(event.clientX)) return
    event.preventDefault()
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? stage.clientWidth : 1
    const raw = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY
    stage.scrollLeft = Math.max(0, Math.min(overflow, stage.scrollLeft + raw * unit))
  }, { passive: false })
  stage.addEventListener('scroll', () => placeDocScroll(true), { passive: true })
  new ResizeObserver(() => placeDocScroll(false)).observe(stage)
}

function paintSheet(sheet, pane) {
  sheet.dataset.pane = pane.id
  sheet.classList.toggle('is-active', pane.id === active.activePaneId)
  const entry = pane.entryId && state.entries.get(pane.entryId)
  const pill = sheet.querySelector('.column-pill')
  const title = pill?.querySelector('.pill-title')
  const close = pill?.querySelector('.pill-x')
  if (title) {
    title.textContent = entry ? labelOf(entry) : ''
    title.hidden = !entry
  }
  if (pill) {
    pill.classList.toggle('has-title', Boolean(entry))
    pill.title = t('sheetGripTitle')
    pill.setAttribute('aria-label', entry ? labelOf(entry) : t('sheetGripAria'))
  }
  if (close) {
    close.hidden = active.panes.length < 2
    close.setAttribute('aria-label', t('paneClose'))
  }
  if (!sheet.querySelector('.pane-edge')) {
    const west = document.createElement('div')
    west.className = 'pane-edge w'
    const east = document.createElement('div')
    east.className = 'pane-edge e'
    sheet.append(west, east)
  }
}

function syncPanes() {
  seatPanes()
  const have = new Map([...els.stage.querySelectorAll('.sheet')].map((sheet) => [sheet.dataset.pane || '', sheet]))
  const used = new Set()
  const sheets = []
  for (const pane of active.panes) {
    let sheet = have.get(pane.id)
    if (!sheet) {
      const blank = [...have.values()].find((item) => !used.has(item) && !item.dataset.pane)
      if (blank) sheet = blank
    }
    if (!sheet) sheet = createSheet()
    used.add(sheet)
    sheets.push(sheet)
  }
  for (const sheet of have.values()) {
    if (!used.has(sheet)) {
      paneViews.delete(sheet.dataset.pane)
      paneEpoch.delete(sheet.dataset.pane)
      sheet.remove()
    }
  }
  const frag = document.createDocumentFragment()
  sheets.forEach((sheet, index) => {
    const pane = active.panes[index]
    paintSheet(sheet, pane)
    bindView(sheet, pane.id)
    frag.append(sheet)
  })
  els.stage.replaceChildren(frag)
  for (const id of [...paneViews.keys()]) {
    if (!active.panes.some((pane) => pane.id === id)) {
      paneViews.delete(id)
      continue
    }
    const view = paneViews.get(id)
    const sheet = els.stage.querySelector(`.sheet[data-pane="${id}"]`)
    if (!sheet) continue
    view.sheet = sheet
    view.scroller = sheet.querySelector('.pane-scroll')
    view.content = sheet.querySelector('.markdown-body')
  }
  layoutFrames()
  paintPager()
  for (const sheet of els.stage.querySelectorAll('.sheet')) {
    mountOverlayScroll(sheet.querySelector('.pane-scroll'), sheet, 'y')
  }
}

function releasePanes(id) {
  const stay = active.panes.filter((pane) => pane.entryId !== id)
  if (stay.length === active.panes.length) return false
  if (!stay.length) {
    active.panes[0].entryId = null
    active.panes = [active.panes[0]]
    active.activePaneId = active.panes[0].id
    active.currentId = null
    return true
  }
  active.panes = stay
  if (!stay.some((pane) => pane.id === active.activePaneId)) active.activePaneId = stay[0].id
  const pane = stay.find((item) => item.id === active.activePaneId)
  active.currentId = pane.entryId
  if (stay.length === 1) adoptSingle(stay[0])
  return true
}

const ICONS = {
  grip: '<svg viewBox="0 0 10 16" width="10" height="14" aria-hidden="true"><path fill="currentColor" d="M1 1h2v2H1zm6 0h2v2H7zM1 7h2v2H1zm6 0h2v2H7zM1 13h2v2H1zm6 0h2v2H7z"/></svg>',
  star: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 1.5l1.76 3.57 3.94.57-2.85 2.78.67 3.93L8 10.5l-3.52 1.85.67-3.93L2.3 5.64l3.94-.57L8 1.5z"/></svg>',
  close: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M4 4l8 8M12 4l-8 8"/></svg>',
  folder: '<svg viewBox="0 0 16 13" width="14" height="12" aria-hidden="true"><path fill="currentColor" d="M1.2 2.4c0-.5.4-.9.9-.9h3.1l1.2 1.3h7.4c.5 0 .9.4.9.9v6.8c0 .5-.4.9-.9.9H2.1c-.5 0-.9-.4-.9-.9V2.4z"/></svg>',
  chevron: '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" d="M2 3.5 5 6.5 8 3.5"/></svg>',
}

const DRAWER_KEY = 'mdreader.drawers'

function drawerCollapsed() {
  try {
    const saved = JSON.parse(localStorage.getItem(DRAWER_KEY) || '[]')
    return new Set(Array.isArray(saved) ? saved : [])
  } catch {
    return new Set()
  }
}

function setDrawerOpen(rootId, open) {
  const closed = drawerCollapsed()
  if (open) closed.delete(rootId)
  else closed.add(rootId)
  localStorage.setItem(DRAWER_KEY, JSON.stringify([...closed]))
}

function activeIds() {
  return state.mode === 'favorites' ? state.favorites : state.playlist
}

function labelOf(entry) {
  return entry.name.replace(/\.(md|markdown)$/i, '')
}

let saveGen = 0
let saveError = null
let restoring = 0
let userScrolled = false

function captureState() {
  return {
    activeTabId: state.activeTabId,
    favorites: state.favorites.slice(),
    tabs: state.tabs.map((tab) => ({
      id: tab.id,
      name: tab.name,
      nameLocked: tab.nameLocked,
      playlist: tab.playlist.slice(),
      selectedId: tab.selectedId,
      currentId: tab.currentId,
      activePaneId: tab.activePaneId,
      panes: tab.panes.map((pane) => ({ id: pane.id, entryId: pane.entryId, width: pane.width || 0, x: pane.x })),
      mode: tab.mode,
      scroll: { ...tab.scroll },
      favoriteScroll: { ...tab.favoriteScroll },
      seen: Object.fromEntries(Object.entries(tab.seen).map(([id, paths]) => [id, [...paths]])),
    })),
  }
}

function saveLists() {
  const gen = ++saveGen
  const snapshot = captureState()
  saveChain = saveChain.then(async () => {
    if (gen !== saveGen) return
    await store.setMeta('state', snapshot)
    if (gen === saveGen) saveError = null
  }).catch((error) => {
    saveError = error
    notify(t('saveFail'))
  })
  return saveChain
}

function rememberScroll() {
  if (restoring) return
  for (const pane of active.panes || []) {
    if (!pane.entryId) continue
    const view = paneViews.get(pane.id)
    if (!view) continue
    const map = active.mode === 'favorites' ? active.favoriteScroll : active.scroll
    map[pane.entryId] = view.scroller.scrollTop
  }
}

function entryReferenced(id, exceptTabId) {
  if (state.favorites.includes(id)) return true
  return state.tabs.some((tab) => {
    if (tab.id === exceptTabId) return false
    return tab.playlist.includes(id) || tab.currentId === id || tab.selectedId === id || tab.panes?.some((pane) => pane.entryId === id)
  })
}

async function forgetEntry(id) {
  for (const tab of state.tabs) {
    delete tab.scroll[id]
    delete tab.favoriteScroll[id]
  }
  if (entryReferenced(id)) return
  state.entries.delete(id)
  await store.deleteEntries([id])
}

function hideToast() {
  clearTimeout(toastTimer)
  els.toast.hidden = true
  els.toastBtn.onclick = null
}

function showToast(message, action) {
  clearTimeout(toastTimer)
  els.toast.hidden = false
  els.toastMsg.textContent = message
  if (action) {
    els.toastBtn.hidden = false
    els.toastBtn.textContent = action.label
    els.toastBtn.onclick = async () => {
      hideToast()
      await action.run()
    }
  } else {
    els.toastBtn.hidden = true
    els.toastBtn.onclick = null
  }
  toastTimer = setTimeout(async () => {
    hideToast()
    if (action?.onExpire) await action.onExpire()
  }, action ? 6000 : 2200)
}

function notify(message) {
  if (undo) return
  showToast(message)
}

function paintMode() {
  const favorites = active.mode === 'favorites'
  els.tabPlaylist.setAttribute('aria-selected', favorites ? 'false' : 'true')
  els.tabFavorites.setAttribute('aria-selected', favorites ? 'true' : 'false')
}

function setMode(mode) {
  const next = mode === 'favorites' ? 'favorites' : 'playlist'
  const backToList = next === 'playlist' && active.mode === 'favorites'
  if (backToList) rememberScroll()
  active.mode = next
  if (backToList) {
    active.currentId = active.selectedId && state.entries.has(active.selectedId) ? active.selectedId : (active.playlist[0] || null)
  }
  paintMode()
  saveLists()
  if (backToList && active.currentId) openEntry(active.currentId, { keepScroll: true })
  else renderList()
}

function cancelConfirm() {
  clearTimeout(confirmTimer)
  els.headConfirm.hidden = true
  els.headNormal.hidden = false
}

function askClear() {
  if (!state.playlist.length) return
  els.headNormal.hidden = true
  els.headConfirm.hidden = false
  clearTimeout(confirmTimer)
  confirmTimer = setTimeout(cancelConfirm, 4000)
}

async function gcRoots() {
  const used = new Set()
  for (const entry of state.entries.values()) {
    if (entry.rootKey) used.add(entry.rootKey)
  }
  for (const tab of state.tabs) {
    for (const id of Object.keys(tab.seen || {})) used.add(id)
  }
  const stale = [...state.roots.keys()].filter((id) => !used.has(id))
  for (const id of stale) {
    state.roots.delete(id)
    for (const tab of state.tabs) delete tab.seen[id]
    forgetRoot(id)
  }
  await store.deleteRoots(stale)
  if (stale.length) saveLists()
}

async function clearPlaylist() {
  cancelConfirm()
  if (!state.playlist.length) return
  const removedIds = state.playlist.slice()
  const removedEntries = removedIds.map((id) => state.entries.get(id)).filter(Boolean)
  const prevCurrent = state.currentId
  const wasViewingQueue = removedIds.includes(prevCurrent)
  undo = { removedIds, removedEntries, prevCurrent, wasViewingQueue }
  state.playlist = []
  active.selectedId = null
  if (wasViewingQueue) {
    active.panes = active.panes.filter((pane) => pane.entryId && !removedIds.includes(pane.entryId))
    if (!active.panes.length) active.panes = [{ id: crypto.randomUUID(), entryId: null, width: 0, x: null }]
    if (!active.panes.some((pane) => pane.id === active.activePaneId)) active.activePaneId = active.panes[0].id
    state.currentId = activePane().entryId
    syncPanes()
    if (!state.currentId) activeView()?.reader.clear()
  }
  const dropped = []
  for (const id of removedIds) {
    delete active.scroll[id]
    if (!entryReferenced(id)) {
      state.entries.delete(id)
      dropped.push(id)
    }
  }
  await store.deleteEntries(dropped)
  await saveLists()
  renderList()
  showToast(t('cleared'), {
    label: t('undo'),
    run: undoClear,
    onExpire: async () => {
      undo = null
      await gcRoots()
    },
  })
}

async function undoClear() {
  if (!undo) return
  const payload = undo
  undo = null
  for (const entry of payload.removedEntries) state.entries.set(entry.id, entry)
  const addedAfter = state.playlist.filter((id) => !payload.removedIds.includes(id))
  state.playlist = [...payload.removedIds, ...addedAfter]
  await store.putEntries(payload.removedEntries)
  await saveLists()
  if (payload.wasViewingQueue && payload.prevCurrent && !state.currentId) {
    await openEntry(payload.prevCurrent)
  } else {
    renderList()
  }
}

async function removeFromPlaylist(id) {
  const index = state.playlist.indexOf(id)
  if (index < 0) return
  state.playlist.splice(index, 1)
  delete active.scroll[id]
  if (active.selectedId === id) active.selectedId = state.playlist[index] ?? state.playlist[index - 1] ?? null
  if (!entryReferenced(id)) {
    state.entries.delete(id)
    await store.deleteEntries([id])
  }
  await gcRoots()
  const opened = active.panes.some((pane) => pane.entryId === id)
  if (opened && active.panes.length === 1) {
    const next = state.playlist[index] ?? state.playlist[index - 1] ?? null
    state.currentId = null
    await saveLists()
    if (next) await openEntry(next)
    else {
      syncPanes()
      activeView()?.reader.clear()
    }
  } else if (opened) {
    releasePanes(id)
    syncPanes()
    await saveLists()
    renderList()
  } else {
    await saveLists()
  }
  renderList()
}

async function findFavorite(entry) {
  for (const id of state.favorites) {
    const fav = state.entries.get(id)
    if (!fav) continue
    const fast = sameFileFast(entry, fav)
    if (fast === true) return fav
    if (fast === false) continue
    if (await sameFile(entry, fav, state.roots)) return fav
  }
  return null
}

async function toggleStar(id) {
  const entry = state.entries.get(id)
  if (!entry) return
  const existing = await findFavorite(entry)
  if (existing) {
    state.favorites = state.favorites.filter((favId) => favId !== existing.id)
    state.entries.delete(existing.id)
    await store.deleteEntries([existing.id])
    await gcRoots()
    if (state.currentId === existing.id) {
      const twin = await findIn(state.playlist, entry)
      state.currentId = twin?.id ?? null
    }
  } else {
    const fav = {
      id: crypto.randomUUID(),
      name: entry.name,
      relativePath: entry.relativePath,
      rootKey: entry.rootKey ?? null,
      fileHandle: entry.fileHandle ?? null,
      ephemeralFile: entry.ephemeralFile ?? null,
    }
    state.favorites.push(fav.id)
    state.entries.set(fav.id, fav)
    await store.putEntries([fav])
    if (entry.ephemeralFile) notify(t('starSession'))
  }
  await saveLists()
  renderList()
}

async function findIn(ids, entry) {
  for (const id of ids) {
    const other = state.entries.get(id)
    if (!other) continue
    const fast = sameFileFast(entry, other)
    if (fast === true) return other
    if (fast === false) continue
    if (await sameFile(entry, other, state.roots)) return other
  }
  return null
}

function markFresh(ids) {
  for (const id of ids) fresh.add(id)
  setTimeout(() => {
    for (const id of ids) fresh.delete(id)
  }, 1300)
}

async function isStarred(entry) {
  if (state.favorites.includes(entry.id)) return true
  for (const id of state.favorites) {
    const fav = state.entries.get(id)
    if (!fav) continue
    const fast = sameFileFast(entry, fav)
    if (fast === true) return true
    if (fast === false) continue
    if (await sameFile(entry, fav, state.roots)) return true
  }
  return false
}

function iconButton(action, label, glyph, extra) {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = `icon-btn${extra ? ` ${extra}` : ''}`
  button.dataset.action = action
  button.setAttribute('aria-label', label)
  button.innerHTML = glyph
  return button
}

function renderRow(id, index, starred) {
  const entry = state.entries.get(id)
  const row = document.createElement('li')
  row.className = 'row'
  row.dataset.id = id
  row.title = entry.relativePath || entry.name
  if (id === state.currentId) row.setAttribute('aria-current', 'true')
  if (fresh.has(id)) row.classList.add('is-new')

  const grip = iconButton('grip', t('reorder'), ICONS.grip)
  grip.classList.add('row-grip')
  const num = document.createElement('span')
  num.className = 'num'
  num.textContent = String(index + 1)
  const title = document.createElement('span')
  title.className = 'title'
  title.textContent = labelOf(entry)
  const actions = document.createElement('span')
  actions.className = 'row-actions'
  const star = iconButton('star', starred ? t('unstar') : t('star'), ICONS.star)
  star.setAttribute('aria-pressed', starred ? 'true' : 'false')
  actions.append(star)
  if (state.mode === 'playlist') {
    actions.append(iconButton('remove', t('remove'), ICONS.close, 'danger'))
  }
  row.append(grip, num, title, actions)
  return row
}

function renderDrawer(root, ids, start, stars) {
  const item = document.createElement('li')
  item.className = 'drawer'
  item.dataset.root = root.id
  const open = !drawerCollapsed().has(root.id)
  item.dataset.open = open ? 'true' : 'false'
  const head = document.createElement('button')
  head.type = 'button'
  head.className = 'drawer-head'
  head.setAttribute('aria-expanded', open ? 'true' : 'false')
  const chevron = document.createElement('span')
  chevron.className = 'drawer-chevron'
  chevron.innerHTML = ICONS.chevron
  const mark = document.createElement('span')
  mark.className = 'drawer-mark'
  mark.innerHTML = ICONS.folder
  const name = document.createElement('span')
  name.className = 'drawer-name'
  name.textContent = root.name || ''
  head.append(chevron, mark, name)
  const files = document.createElement('ol')
  files.className = 'drawer-files'
  ids.forEach((id, offset) => files.append(renderRow(id, start + offset, stars.has(id))))
  item.append(head, files)
  return item
}

async function renderList() {
  const token = ++listToken
  const ids = activeIds().filter((id) => state.entries.has(id))
  if (state.mode === 'playlist') state.playlist = state.playlist.filter((id) => state.entries.has(id))
  else state.favorites = state.favorites.filter((id) => state.entries.has(id))
  const stars = new Set()
  await Promise.all(ids.map(async (id) => {
    if (await isStarred(state.entries.get(id))) stars.add(id)
  }))
  if (token !== listToken) return

  const frag = document.createDocumentFragment()
  let index = 0
  for (const run of listRuns(ids, (id) => {
    const entry = state.entries.get(id)
    return entry?.rootKey && state.roots.has(entry.rootKey) ? entry.rootKey : ''
  })) {
    const root = run.rootId && state.roots.get(run.rootId)
    if (root) frag.append(renderDrawer(root, run.ids, index, stars))
    else {
      for (const id of run.ids) frag.append(renderRow(id, index, stars.has(id)))
    }
    index += run.ids.length
  }
  els.list.replaceChildren(frag)

  const current = els.list.querySelector('[aria-current="true"]')
  current?.scrollIntoView({ block: 'nearest' })

  els.countPlaylist.textContent = state.playlist.length ? String(state.playlist.length) : ''
  els.countFavorites.textContent = state.favorites.length ? String(state.favorites.length) : ''
  els.listEmpty.hidden = ids.length > 0
  els.listEmpty.textContent = state.mode === 'favorites' ? t('emptyFavorites') : t('emptyList')
  els.clear.disabled = state.playlist.length === 0
  els.copyDocs.disabled = copying || state.playlist.length === 0

  paintPager()
}

let copying = false
let menuClearTimer = 0

function copyOpenDocuments() {
  const ids = state.playlist.filter((id) => state.entries.has(id))
  if (!ids.length || copying) return
  copying = true
  els.copyDocs.disabled = true
  const pending = (async () => {
    const parts = []
    let failed = 0
    for (const id of ids) {
      const entry = state.entries.get(id)
      try {
        const file = await readEntryFile(entry, state.roots)
        const text = (await file.text()).replace(/\s+$/, '')
        const name = entry.relativePath || entry.name
        parts.push(text ? `${name}\n\n${text}` : name)
      } catch {
        failed += 1
      }
    }
    return { parts, failed }
  })()
  const blob = pending.then(({ parts }) => {
    if (!parts.length) throw new Error('empty')
    return new Blob([parts.join('\n\n---\n\n')], { type: 'text/plain' })
  })
  navigator.clipboard.write([new ClipboardItem({ 'text/plain': blob })])
    .then(() => pending)
    .then(({ parts, failed }) => {
      if (failed) notify(t('copyPartial', { n: parts.length, failed }))
      else if (parts.length === 1) notify(t('copyOne'))
      else notify(t('copyMany', { n: parts.length }))
    })
    .catch(() => pending.then(
      ({ parts }) => notify(parts.length ? t('copyFail') : t('copyUnread')),
      () => notify(t('copyUnread')),
    ))
    .finally(() => {
      copying = false
      els.copyDocs.disabled = state.playlist.length === 0
    })
}

function messageFor(error) {
  if (error?.name === 'NotAllowedError') return t('needAllow')
  if (error?.name === 'NotFoundError') return t('missingFile')
  return t('openFail')
}

let shown = null
let refreshing = false
let refreshAgain = false
let refreshTimer = 0
let booted = false
let missingNotified = null
let diskObserver = null
let watchGen = 0

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function readingScroll(tab, mode, id) {
  const map = mode === 'favorites' ? tab.favoriteScroll : tab.scroll
  return map[id] || 0
}

function settleImages(root, ms) {
  const images = [...root.querySelectorAll('img')]
  if (!images.length) return Promise.resolve()
  return new Promise((resolve) => {
    let pending = 0
    const finish = () => {
      pending -= 1
      if (pending <= 0) resolve()
    }
    const timer = setTimeout(resolve, ms)
    for (const image of images) {
      if (image.complete) continue
      pending += 1
      const done = () => {
        clearTimeout(timer)
        finish()
      }
      image.addEventListener('load', done, { once: true })
      image.addEventListener('error', done, { once: true })
    }
    if (pending === 0) {
      clearTimeout(timer)
      resolve()
    }
  })
}

function paneHasDoc(pane) {
  return Boolean(pane?.entryId && state.entries.has(pane.entryId))
}

function paneInView(pane) {
  if (!pane || typeof pane.x !== 'number') return false
  const left = els.stage.scrollLeft
  const right = left + els.stage.clientWidth
  const overlap = Math.min(pane.x + (pane.width || 0), right) - Math.max(pane.x, left)
  return overlap > 48
}

function dropBlankPanes(keepId) {
  const blanks = active.panes.filter((pane) => pane.id !== keepId && !paneHasDoc(pane))
  if (!blanks.length) return
  for (const pane of blanks) paneEpoch.set(pane.id, (paneEpoch.get(pane.id) || 0) + 1)
  active.panes = active.panes.filter((pane) => pane.id === keepId || paneHasDoc(pane))
  if (!active.panes.some((pane) => pane.id === active.activePaneId)) active.activePaneId = keepId
}

function placeEntry(id, options = {}) {
  const existing = active.panes.find((pane) => pane.entryId === id && state.entries.has(id))
  if (options.beside) {
    if (existing) {
      active.activePaneId = existing.id
      active.currentId = id
      dropBlankPanes(existing.id)
      return existing
    }
    const anchor = activePane()
    if (anchor && !paneHasDoc(anchor)) {
      anchor.entryId = id
      active.activePaneId = anchor.id
      active.currentId = id
      dropBlankPanes(anchor.id)
      return anchor
    }
    dropBlankPanes(anchor?.id)
    const pane = { id: crypto.randomUUID(), entryId: id, width: 0, x: null }
    const at = Math.max(0, active.panes.findIndex((item) => item.id === active.activePaneId))
    active.panes.splice(at + 1, 0, pane)
    seatPanes()
    active.activePaneId = pane.id
    active.currentId = id
    return pane
  }
  const requested = options.paneId && active.panes.find((pane) => pane.id === options.paneId)
  const onScreen = active.panes.find((pane) => paneInView(pane) && !paneHasDoc(pane))
  const pane = requested || onScreen || active.panes.find((item) => !paneHasDoc(item)) || activePane()
  if (existing && existing.id !== pane.id && paneHasDoc(pane)) {
    active.activePaneId = existing.id
    active.currentId = id
    dropBlankPanes(existing.id)
    return existing
  }
  pane.entryId = id
  active.activePaneId = pane.id
  active.currentId = id
  dropBlankPanes(pane.id)
  return pane
}

async function renderPane(pane, options = {}) {
  const view = paneViews.get(pane.id)
  const entry = pane.entryId && state.entries.get(pane.entryId)
  if (!view) return
  if (!entry) {
    view.reader.clear()
    if (pane.id === active.activePaneId) {
      shown = null
      retargetWatch(null)
    }
    return
  }
  const tabId = state.activeTabId
  const mode = active.mode
  const id = entry.id
  const token = (paneEpoch.get(pane.id) || 0) + 1
  paneEpoch.set(pane.id, token)
  if (pane.id === active.activePaneId) openToken = token
  const stale = () => paneEpoch.get(pane.id) !== token || state.activeTabId !== tabId || !active.panes.some((item) => item.id === pane.id && item.entryId === id)
  restoring += 1
  userScrolledPanes.delete(pane.id)
  view.sheet.setAttribute('aria-busy', 'true')
  try {
    const file = await readEntryFile(entry, state.roots)
    const text = await file.text()
    if (stale()) return
    await view.reader.show(text, entry, stale)
    if (stale()) return
    const saved = readingScroll(active, mode, id)
    view.scroller.scrollTop = saved
    await settleImages(view.content, 900)
    if (stale() || userScrolledPanes.has(pane.id)) return
    view.scroller.scrollTop = saved
    const late = () => {
      if (userScrolledPanes.has(pane.id) || stale()) return
      restoring += 1
      view.scroller.scrollTop = saved
      restoring -= 1
    }
    for (const image of view.content.querySelectorAll('img')) {
      if (image.complete) continue
      image.addEventListener('load', late, { once: true })
      image.addEventListener('error', late, { once: true })
    }
    if (pane.id === active.activePaneId) {
      shown = { id, mtime: file.lastModified, size: file.size, text }
      missingNotified = null
      retargetWatch(entry)
    }
  } catch (error) {
    if (stale()) return
    if (pane.id === active.activePaneId) {
      shown = null
      retargetWatch(null)
    }
    view.reader.clear()
    view.reader.fail(messageFor(error))
    if (error?.name === 'NotAllowedError') await refreshPermission()
  } finally {
    restoring = Math.max(0, restoring - 1)
    if (paneEpoch.get(pane.id) === token) view.sheet.removeAttribute('aria-busy')
  }
}

async function openEntry(id, options = {}) {
  if (!state.entries.has(id)) return
  if (!options.keepScroll) rememberScroll()
  const pane = placeEntry(id, options)
  syncPanes()
  revealPane(pane)
  paintPager()
  renderList()
  saveLists()
  await renderPane(pane, options)
}

function revealPane(pane) {
  if (!pane || typeof pane.x !== 'number') return
  const span = els.stage.clientWidth
  const view = els.stage.scrollLeft
  if (pane.x >= view && pane.x + Math.min(pane.width, span) <= view + span) return
  els.stage.scrollLeft = Math.max(0, pane.x - 16)
}

async function openIdsBeside(ids) {
  const unique = []
  const seen = new Set()
  for (const id of ids) {
    if (!id || seen.has(id) || !state.entries.has(id)) continue
    seen.add(id)
    unique.push(id)
  }
  if (!unique.length) return
  rememberScroll()
  const width = readingWidth()
  const origin = layoutApi.columnBox().x
  const current = active.currentId
  const panes = unique.map((entryId, index) => ({
    id: crypto.randomUUID(),
    entryId,
    width,
    x: origin + index * width,
  }))
  const focus = panes.find((pane) => pane.entryId === current) || panes[0]
  active.panes = panes
  active.activePaneId = focus.id
  active.currentId = focus.entryId
  syncPanes()
  renderList()
  saveLists()
  revealPane(focus)
  await Promise.all(panes.map((pane) => renderPane(pane)))
}

function closeBeside() {
  if (active.panes.length < 2) return
  rememberScroll()
  for (const pane of active.panes) paneEpoch.set(pane.id, (paneEpoch.get(pane.id) || 0) + 1)
  const keep = active.panes[0]
  keep.entryId = null
  keep.width = 0
  keep.x = null
  active.panes = [keep]
  active.activePaneId = keep.id
  active.currentId = null
  immersedId = null
  immerseBackup = null
  document.documentElement.classList.remove('is-immersed')
  shown = null
  retargetWatch(null)
  syncPanes()
  activeView()?.reader.clear()
  renderList()
  saveLists()
  els.stage.scrollLeft = 0
}

async function presentPanes() {
  syncPanes()
  renderList()
  const panes = active.panes.filter((pane) => pane.entryId && state.entries.has(pane.entryId))
  if (!panes.length) {
    activeView()?.reader.clear()
    shown = null
    retargetWatch(null)
    return
  }
  await Promise.all(panes.map((pane) => renderPane(pane, { keepScroll: true })))
}

function activatePane(paneId) {
  const pane = active.panes.find((item) => item.id === paneId)
  if (!pane || pane.id === active.activePaneId) return
  rememberScroll()
  active.activePaneId = pane.id
  active.currentId = pane.entryId
  syncPanes()
  renderList()
  saveLists()
  const entry = pane.entryId && state.entries.get(pane.entryId)
  if (entry) retargetWatch(entry)
  else retargetWatch(null)
}

function closePane(paneId) {
  if (active.panes.length < 2) return
  rememberScroll()
  const index = active.panes.findIndex((pane) => pane.id === paneId)
  if (index < 0) return
  const closing = active.panes[index]
  active.panes.splice(index, 1)
  if (closing.id === immersedId) {
    immersedId = null
    immerseBackup = null
    document.documentElement.classList.remove('is-immersed')
  }
  if (closing.id === active.activePaneId) {
    const neighbor = active.panes[index] || active.panes[index - 1]
    active.activePaneId = neighbor.id
    active.currentId = neighbor.entryId
  }
  if (active.panes.length === 1) adoptSingle(active.panes[0])
  syncPanes()
  renderList()
  saveLists()
  const pane = activePane()
  const entry = pane.entryId && state.entries.get(pane.entryId)
  if (entry) retargetWatch(entry)
  else {
    shown = null
    retargetWatch(null)
    activeView()?.reader.clear()
  }
}

async function canRead(handle) {
  if (!supportsPicker(handle)) return true
  try {
    return (await handle.queryPermission({ mode: 'read' })) === 'granted'
  } catch {
    return false
  }
}

async function refreshCurrent() {
  if (document.hidden) return
  if (refreshing) {
    refreshAgain = true
    return
  }
  const id = state.currentId
  const entry = id && state.entries.get(id)
  if (!entry || entry.ephemeralFile) return
  if (entry.rootKey) {
    const root = state.roots.get(entry.rootKey)
    if (root && !(await canRead(root.handle))) return
  } else if (entry.fileHandle && !(await canRead(entry.fileHandle))) return
  const token = openToken
  refreshing = true
  try {
    let file = await readEntryFile(entry, state.roots)
    if (token !== openToken || state.currentId !== id) return
    if (shown?.id === id && shown.mtime === file.lastModified && shown.size === file.size) return
    await delay(280)
    if (token !== openToken || state.currentId !== id) return
    file = await readEntryFile(entry, state.roots)
    const text = await file.text()
    if (token !== openToken || state.currentId !== id) return
    if (shown?.id === id && shown.text === text) {
      shown = { id, mtime: file.lastModified, size: file.size, text }
      return
    }
    const view = activeView()
    const scroll = view?.scroller.scrollTop || 0
    await view?.reader.show(text, entry, () => token !== openToken || state.currentId !== id)
    if (token !== openToken || state.currentId !== id) return
    if (view) view.scroller.scrollTop = scroll
    state.scroll[id] = scroll
    shown = { id, mtime: file.lastModified, size: file.size, text }
    missingNotified = null
  } catch (error) {
    if (token !== openToken || state.currentId !== id) return
    if (error?.name === 'NotAllowedError') {
      await refreshPermission()
      return
    }
    if (error?.name === 'NotFoundError' && !entry.rootKey && missingNotified !== id) {
      missingNotified = id
      notify(t('gone'))
    }
  } finally {
    refreshing = false
    if (refreshAgain) {
      refreshAgain = false
      refreshCurrent()
    }
  }
}

function armWatch() {
  clearInterval(refreshTimer)
  refreshTimer = 0
  if (!booted || document.hidden) return
  refreshTimer = setInterval(() => {
    refreshCurrent()
    refreshFolders()
  }, 1200)
}

function samePathSet(known, paths) {
  if (!known || known.length !== paths.length) return false
  const set = new Set(known)
  return paths.every((path) => set.has(path))
}

function noteSeen(rootId, paths) {
  if (!rootId) return
  const known = new Set(state.seen[rootId] || [])
  for (const path of paths) known.add(path)
  state.seen[rootId] = [...known]
}

function forgetRoot(id) {
  rootObservers.get(id)?.disconnect?.()
  rootObservers.delete(id)
  delete state.seen[id]
}

const rootObservers = new Map()
let folderBusy = false
let foldersAgain = false
let suspendFolderScan = false
let folderKick = 0

function kickFolders() {
  clearTimeout(folderKick)
  folderKick = setTimeout(() => { refreshFolders() }, 200)
}

async function watchRoot(root) {
  if (!root || rootObservers.has(root.id) || typeof FileSystemObserver !== 'function') return
  try {
    const observer = new FileSystemObserver(() => { kickFolders() })
    try {
      await observer.observe(root.handle, { recursive: true })
    } catch {
      await observer.observe(root.handle)
    }
    rootObservers.set(root.id, observer)
  } catch {
    // 주기적인 다시 읽기가 같은 일을 합니다.
  }
}

function pathsGone(rootId) {
  const paths = new Set(state.seen[rootId] || [])
  for (const id of state.playlist) {
    const entry = state.entries.get(id)
    if (entry?.rootKey === rootId && entry.relativePath) paths.add(entry.relativePath)
  }
  return [...paths]
}

async function refreshFolders() {
  if (suspendFolderScan || document.hidden) return
  if (folderBusy) {
    foldersAgain = true
    return
  }
  if (!state.roots.size) return
  folderBusy = true
  try {
    const additions = []
    const removals = []
    let seenDirty = false
    for (const root of rootsToScan()) {
      if (!(await canRead(root.handle))) {
        if (root.linked) markReconnect(root)
        continue
      }
      let found
      try {
        found = await collectMarkdown(root.handle)
      } catch (error) {
        if (root.linked || error?.name === 'NotFoundError' || error?.name === 'SecurityError') {
          if (root.linked) markReconnect(root)
          continue
        }
        if (error?.name === 'NotAllowedError') {
          await refreshPermission()
          return
        }
        continue
      }
      const paths = found.map((file) => file.relativePath)
      if (!state.seen[root.id]) {
        const inList = new Set()
        for (const id of state.playlist) {
          const entry = state.entries.get(id)
          if (entry?.rootKey === root.id && entry.relativePath) inList.add(entry.relativePath)
        }
        state.seen[root.id] = inList.size ? [...inList] : paths
        seenDirty = true
      }
      const seen = new Set(state.seen[root.id])
      const foundSet = new Set(paths)
      for (const file of found) {
        if (!seen.has(file.relativePath)) additions.push({ root, file })
      }
      for (const path of seen) {
        if (!foundSet.has(path)) removals.push({ rootId: root.id, path })
      }
      if (!samePathSet(state.seen[root.id], paths)) {
        state.seen[root.id] = paths
        seenDirty = true
      }
      watchRoot(root)
    }
    if (!additions.length && !removals.length) {
      if (seenDirty) saveLists()
      return
    }

    const gone = new Set()
    for (const { rootId, path } of removals) {
      for (const id of state.playlist) {
        const entry = state.entries.get(id)
        if (entry?.rootKey === rootId && entry.relativePath === path) gone.add(id)
      }
    }
    const removedCurrent = gone.has(state.currentId)
    let neighbor = null
    if (removedCurrent) {
      const index = state.playlist.indexOf(state.currentId)
      neighbor = state.playlist.slice(index + 1).find((id) => !gone.has(id))
        ?? [...state.playlist.slice(0, index)].reverse().find((id) => !gone.has(id))
        ?? null
    }
    const keptFavorites = new Set(state.favorites)
    const deletable = [...gone].filter((id) => !keptFavorites.has(id))
    state.playlist = state.playlist.filter((id) => !gone.has(id))
    for (const id of deletable) {
      state.entries.delete(id)
      delete state.scroll[id]
    }

    const added = additions.map(({ root, file }) => ({
      id: crypto.randomUUID(),
      name: file.name,
      relativePath: file.relativePath,
      rootKey: root.id,
      fileHandle: null,
    }))
    for (const entry of added) state.entries.set(entry.id, entry)
    state.playlist.push(...added.map((entry) => entry.id))
    if (added.length) markFresh(added.map((entry) => entry.id))
    if (deletable.length) await store.deleteEntries(deletable)
    if (added.length) await store.putEntries(added)
    await gcRoots()

    const notes = []
    if (added.length === 1) notes.push(t('addedOne'))
    else if (added.length) notes.push(t('addedMany', { n: added.length }))
    const removedCount = removals.length
    if (removedCount === 1) notes.push(t('removedOne'))
    else if (removedCount) notes.push(t('removedMany', { n: removedCount }))

    for (const goneId of gone) {
      if (goneId !== state.currentId) releasePanes(goneId)
    }
    if (removedCurrent) {
      state.currentId = null
      await saveLists()
      const next = neighbor || added[0]?.id || null
      if (next) await openEntry(next)
      else {
        syncPanes()
        activeView()?.reader.clear()
        await renderList()
      }
    } else if (!state.currentId && added[0]) {
      await saveLists()
      await openEntry(added[0].id)
    } else {
      await saveLists()
      await renderList()
      if (added.length && state.mode === 'playlist') {
        els.list.querySelector(`[data-id="${added[0].id}"]`)?.scrollIntoView({ block: 'nearest' })
      }
    }
    if (notes.length) notify(notes.join(' '))
  } finally {
    folderBusy = false
    if (foldersAgain) {
      foldersAgain = false
      refreshFolders()
    }
  }
}

async function retargetWatch(entry) {
  const gen = ++watchGen
  diskObserver?.disconnect?.()
  diskObserver = null
  if (!entry || entry.ephemeralFile || typeof FileSystemObserver !== 'function') return
  try {
    const handle = await fileHandleOf(entry, state.roots)
    if (!handle || gen !== watchGen) return
    const observer = new FileSystemObserver(() => { refreshCurrent() })
    await observer.observe(handle)
    if (gen !== watchGen) {
      observer.disconnect()
      return
    }
    diskObserver = observer
  } catch {
    if (gen === watchGen) diskObserver = null
  }
}

function neighborId(delta, paneId) {
  const ids = activeIds().filter((id) => state.entries.has(id))
  if (!ids.length) return null
  const focus = (paneId && active.panes.find((pane) => pane.id === paneId)) || activePane()
  const blocked = new Set(active.panes
    .filter((pane) => pane.id !== focus?.id)
    .map((pane) => pane.entryId)
    .filter(Boolean))
  let index = ids.indexOf(focus?.entryId)
  if (index < 0) index = delta > 0 ? -1 : ids.length
  for (let cursor = index + delta; cursor >= 0 && cursor < ids.length; cursor += delta) {
    if (!blocked.has(ids[cursor])) return ids[cursor]
  }
  return null
}

function paintPager() {
  const prev = !neighborId(-1)
  const next = !neighborId(1)
  els.pagerPrev.disabled = prev
  els.pagerNext.disabled = next
  const menuPrev = $('menu-prev')
  const menuNext = $('menu-next')
  if (menuPrev) menuPrev.disabled = !neighborId(-1, readMenuPane)
  if (menuNext) menuNext.disabled = !neighborId(1, readMenuPane)
  paintBesideClose()
}

function paintBesideClose() {
  const open = active.panes.length >= 2
  const label = t('closeBeside')
  const hint = t('closeBesideHint')
  const bar = $('close-beside')
  const list = $('close-beside-list')
  bar.hidden = !open
  list.hidden = !open
  bar.title = hint
  bar.setAttribute('aria-label', label)
  list.textContent = label
  list.title = hint
}

function step(delta) {
  const id = neighborId(delta)
  if (!id) {
    paintPager()
    return
  }
  openEntry(id)
}

async function adoptRoot(dirHandle) {
  for (const root of state.roots.values()) {
    try {
      if (await root.handle.isSameEntry(dirHandle)) return root
    } catch {
      // 다음 폴더와 비교합니다.
    }
  }
  const root = { id: crypto.randomUUID(), name: dirHandle.name, handle: dirHandle }
  state.roots.set(root.id, root)
  await store.putRoot(root)
  return root
}

async function appendEntries(entries, { announce } = {}) {
  if (!entries.length) {
    notify(t('noMarkdown'))
    return
  }
  for (const entry of entries) state.entries.set(entry.id, entry)
  state.playlist.push(...entries.map((entry) => entry.id))
  markFresh(entries.map((entry) => entry.id))
  await store.putEntries(entries)
  await saveLists()
  if (state.mode !== 'playlist') setMode('playlist')
  else renderList()
  const row = els.list.querySelector(`[data-id="${entries[0].id}"]`)
  row?.scrollIntoView({ block: 'nearest' })
  if (!state.currentId) await openEntry(entries[0].id)
  if (announce) {
    notify(entries.length === 1 ? t('appendedOne') : t('appendedMany', { n: entries.length }))
  }
}

async function appendDirectory(dirHandle) {
  suspendFolderScan = true
  try {
    return await appendDirectoryNow(dirHandle)
  } finally {
    suspendFolderScan = false
  }
}

async function appendDirectoryNow(dirHandle) {
  const found = await collectMarkdown(dirHandle)
  if (!found.length) return false
  const root = await adoptRoot(dirHandle)
  noteSeen(root.id, found.map((file) => file.relativePath))
  const entries = found.map((file) => ({
    id: crypto.randomUUID(),
    name: file.name,
    relativePath: file.relativePath,
    rootKey: root.id,
    fileHandle: null,
  }))
  await appendEntries(entries, { announce: true })
  watchRoot(root)
  return true
}

async function appendLooseFile(file) {
  if (!isMarkdown(file.name)) return false
  await appendEntries([{
    id: crypto.randomUUID(),
    name: file.name,
    relativePath: file.name,
    rootKey: null,
    fileHandle: null,
    ephemeralFile: file,
  }], { announce: true })
  return true
}

async function ingestHandles(handles) {
  let added = false
  const files = []
  for (const handle of handles) {
    if (!handle) continue
    if (handle.kind === 'directory') {
      added = await appendDirectory(handle) || added
    } else if (handle.kind === 'file') {
      files.push(handle)
    } else if (typeof handle.arrayBuffer === 'function' || typeof handle.text === 'function') {
      const ok = await appendLooseFile(handle)
      added = added || ok
    }
  }
  const markdown = files.filter((handle) => isMarkdown(handle.name))
  if (markdown.length) {
    await appendEntries(markdown.map((handle) => ({
      id: crypto.randomUUID(),
      name: handle.name,
      relativePath: handle.name,
      rootKey: null,
      fileHandle: handle,
    })), { announce: true })
    added = true
  }
  if (!added) notify(t('noMarkdown'))
}

async function openFiles() {
  if (typeof window.showOpenFilePicker !== 'function') {
    notify(t('filesNeedBrowser'))
    return
  }
  try {
    const handles = await window.showOpenFilePicker({
      multiple: true,
      excludeAcceptAllOption: false,
      types: [{
        description: 'Markdown',
        accept: {
          'text/markdown': ['.md', '.markdown'],
          'text/plain': ['.md', '.markdown'],
        },
      }],
    })
    await ingestHandles(handles)
  } catch (error) {
    if (error?.name !== 'AbortError') notify(t('filesFail'))
  }
}

async function openRelative(path, paneId) {
  const pane = active.panes.find((item) => item.id === paneId) || activePane()
  const current = state.entries.get(pane?.entryId || state.currentId)
  if (!current?.rootKey || !path) return
  const existing = state.playlist
    .map((id) => state.entries.get(id))
    .find((entry) => entry && entry.rootKey === current.rootKey && entry.relativePath === path)
  if (existing) {
    if (state.mode !== 'playlist') setMode('playlist')
    await openEntry(existing.id, { paneId: pane?.id })
    return
  }
  noteSeen(current.rootKey, [path])
  const entry = {
    id: crypto.randomUUID(),
    name: path.split('/').pop(),
    relativePath: path,
    rootKey: current.rootKey,
    fileHandle: null,
  }
  await appendEntries([entry], { announce: true })
  await openEntry(entry.id, { paneId: pane?.id })
}

function supportsPicker(handle) {
  return handle && typeof handle.queryPermission === 'function'
}

async function refreshPermission() {
  const handles = []
  const seen = new Set()
  for (const id of [...state.playlist, ...state.favorites]) {
    const entry = state.entries.get(id)
    if (!entry) continue
    if (entry.rootKey) {
      if (seen.has(entry.rootKey)) continue
      seen.add(entry.rootKey)
      const root = state.roots.get(entry.rootKey)
      if (supportsPicker(root?.handle)) handles.push(root.handle)
    } else if (supportsPicker(entry.fileHandle)) {
      handles.push(entry.fileHandle)
    }
  }
  const checks = await Promise.all(handles.map(async (handle) => {
    try {
      return (await handle.queryPermission({ mode: 'read' })) === 'granted' ? null : handle
    } catch {
      return handle
    }
  }))
  pendingHandles = checks.filter(Boolean)
  els.perm.hidden = pendingHandles.length === 0
}

async function grantPermission() {
  if (reconnectRootId && nativeAvailable) {
    requestNativeFolder('bind', reconnectRootId)
    return
  }
  for (const handle of pendingHandles) {
    try {
      await handle.requestPermission({ mode: 'read' })
    } catch {
      // 다음 항목을 계속 묻습니다.
    }
  }
  await refreshPermission()
  if (active.panes.some((pane) => pane.entryId)) await presentPanes()
  else if (state.playlist[0]) await openEntry(state.playlist[0])
}

function bindReorder() {
  let drag = null
  els.list.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('[data-action="grip"]')
    if (!grip || event.button !== 0) return
    event.preventDefault()
    const row = grip.closest('.row')
    if (!row) return
    drag = {
      id: row.dataset.id,
      pointerId: event.pointerId,
      indicator: document.createElement('div'),
      moved: false,
      beforeId: row.dataset.id,
    }
    drag.indicator.className = 'drop-line'
    try { grip.setPointerCapture(event.pointerId) } catch { /* 캡처할 포인터가 없을 수 있습니다. */ }
  })

  function insertionPoint(clientY) {
    const rows = [...els.list.querySelectorAll('.row')]
    const targets = []
    for (const row of rows) {
      if (row.getBoundingClientRect().height > 0) targets.push({ kind: 'row', el: row })
    }
    for (const drawer of els.list.querySelectorAll('.drawer[data-open="false"]')) {
      const head = drawer.querySelector('.drawer-head')
      if (head) targets.push({ kind: 'head', el: head, drawer })
    }
    targets.sort((a, b) => a.el.getBoundingClientRect().top - b.el.getBoundingClientRect().top)
    for (const target of targets) {
      const rect = target.el.getBoundingClientRect()
      if (clientY >= rect.top + rect.height / 2) continue
      if (target.kind === 'row') return { beforeId: target.el.dataset.id, anchor: target.el }
      const group = [...target.drawer.querySelectorAll('.row')]
      if (!group.length) continue
      return { beforeId: group[0].dataset.id, anchor: target.drawer.querySelector('.drawer-files') }
    }
    return { beforeId: null, anchor: null }
  }

  els.list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const point = insertionPoint(event.clientY)
    drag.moved = true
    drag.beforeId = point.beforeId
    drag.indicator.remove()
    if (point.anchor) point.anchor.before(drag.indicator)
    else els.list.append(drag.indicator)
  })

  async function finish(event) {
    if (!drag || event.pointerId !== drag.pointerId) return
    const { id, indicator, moved, beforeId } = drag
    drag = null
    indicator.remove()
    if (!moved) return
    const ids = activeIds().slice()
    const from = ids.indexOf(id)
    let insertAt = beforeId ? ids.indexOf(beforeId) : ids.length
    if (from < 0 || insertAt < 0) return
    if (insertAt === from || insertAt === from + 1) return
    ids.splice(from, 1)
    if (from < insertAt) insertAt -= 1
    ids.splice(insertAt, 0, id)
    if (state.mode === 'favorites') state.favorites = ids
    else state.playlist = ids
    await saveLists()
    renderList()
  }

  els.list.addEventListener('pointerup', finish)
  els.list.addEventListener('pointercancel', finish)

  els.list.addEventListener('click', async (event) => {
    const head = event.target.closest('.drawer-head')
    if (head) {
      const drawer = head.closest('.drawer')
      const open = drawer.dataset.open !== 'true'
      drawer.dataset.open = open ? 'true' : 'false'
      head.setAttribute('aria-expanded', open ? 'true' : 'false')
      setDrawerOpen(drawer.dataset.root, open)
      return
    }
    const row = event.target.closest('.row')
    if (!row) return
    const action = event.target.closest('[data-action]')?.dataset.action
    if (action === 'grip') return
    if (action === 'star') {
      await toggleStar(row.dataset.id)
      return
    }
    if (action === 'remove') {
      await removeFromPlaylist(row.dataset.id)
      return
    }
    if (event.ctrlKey || event.metaKey) await openEntry(row.dataset.id, { beside: true })
    else await openEntry(row.dataset.id)
  })
}

let dragDepth = 0

function isFileDrag(event) {
  return [...(event.dataTransfer?.types || [])].includes('Files')
}

window.addEventListener('dragenter', (event) => {
  if (!isFileDrag(event)) return
  dragDepth += 1
  els.app.classList.add('dropping')
})

window.addEventListener('dragover', (event) => {
  if (!isFileDrag(event)) return
  event.preventDefault()
})

window.addEventListener('dragleave', () => {
  dragDepth = Math.max(0, dragDepth - 1)
  if (dragDepth === 0) els.app.classList.remove('dropping')
})

window.addEventListener('drop', async (event) => {
  if (!isFileDrag(event)) return
  event.preventDefault()
  dragDepth = 0
  els.app.classList.remove('dropping')
  const items = [...event.dataTransfer.items].filter((item) => item.kind === 'file')
  const filesNow = items.map((item) => {
    try { return item.getAsFile() } catch { return null }
  })
  const handles = await Promise.all(items.map(async (item, index) => {
    const file = filesNow[index]
    if (typeof item.getAsFileSystemHandle === 'function') {
      try {
        const pending = item.getAsFileSystemHandle()
        const handle = file
          ? await Promise.race([
            pending,
            new Promise((resolve) => setTimeout(() => resolve(null), 300)),
          ])
          : await pending
        if (handle) return handle
      } catch {
        // 바로 잡아 둔 파일로 이어 갑니다.
      }
    }
    return file
  }))
  await ingestHandles(handles.filter(Boolean))
})

function closeFontMenu() {
  els.fontMenu.hidden = true
  els.fontPreset.setAttribute('aria-expanded', 'false')
}

function paintFontChoice(preset) {
  els.fontCurrent.textContent = preset.label
  for (const option of els.fontMenu.querySelectorAll('[data-font]')) {
    option.setAttribute('aria-selected', option.dataset.font === preset.id ? 'true' : 'false')
  }
}

function buildFontMenu() {
  const frag = document.createDocumentFragment()
  for (const preset of FONT_PRESETS) {
    const item = document.createElement('li')
    const button = document.createElement('button')
    button.type = 'button'
    button.dataset.font = preset.id
    button.setAttribute('role', 'option')
    const sample = document.createElement('span')
    sample.className = 'font-sample'
    sample.style.fontFamily = preset.family
    sample.textContent = fontSample()
    const meta = document.createElement('span')
    meta.className = 'font-meta'
    meta.textContent = `${preset.label} · ${t(preset.note)}`
    button.append(sample, meta)
    item.append(button)
    frag.append(item)
  }
  els.fontMenu.replaceChildren(frag)
}

async function chooseFont(id, rerender) {
  const preset = presetById(id)
  document.documentElement.style.setProperty('--reader-font', preset.family)
  document.documentElement.style.setProperty('--reader-size', preset.size)
  document.documentElement.style.setProperty('--reader-leading', preset.leading)
  localStorage.setItem('mdreader.font', preset.id)
  setReaderFont(preset.family)
  paintFontChoice(preset)
  await preset.load?.()
  if (rerender && active.panes.some((pane) => pane.entryId)) await presentPanes()
}

const THEMES = [
  { id: 'light', name: 'lightName', night: false },
  { id: 'sepia', name: 'sepiaName', night: false },
  { id: 'gray', name: 'grayName', night: true },
  { id: 'dim', name: 'dimName', night: true },
  { id: 'dark', name: 'darkName', night: true },
]

function knownTheme(theme) {
  return THEMES.some((item) => item.id === theme) ? theme : 'light'
}

function themeById(theme) {
  return THEMES.find((item) => item.id === theme) || THEMES[0]
}

function paintTheme() {
  const current = themeById(knownTheme(document.documentElement.dataset.theme))
  const label = `${t('themeTitle')}, ${t(current.name)}`
  els.theme.title = label
  els.theme.setAttribute('aria-label', label)
}

function applyTheme(theme, rerender) {
  const next = knownTheme(theme)
  document.documentElement.dataset.theme = next
  localStorage.setItem('mdreader.theme', next)
  setReaderTheme(themeById(next).night ? 'dark' : 'light')
  paintTheme()
  hostPost({ command: 'theme', value: next })
  if (!$('app-menu').hidden) paintAppMenu()
  if (rerender && active.panes.some((pane) => pane.entryId)) presentPanes()
}

function applyLanguage() {
  const code = getLang()
  document.documentElement.lang = code
  els.lang.textContent = langChoice(code).short
  els.lang.title = t('langTitle')
  els.lang.setAttribute('aria-label', t('langLabel'))
  paintTheme()
  els.copyDocs.textContent = t('copy')
  els.copyDocs.title = t('copyTitle')
  els.clear.textContent = t('clear')
  els.clearNote.textContent = t('clearNote')
  $('clear-yes').textContent = t('clear')
  $('clear-no').textContent = t('cancel')
  $('open-files').textContent = t('openFiles')
  $('open-folder').textContent = t('openFolder')
  $('open-folder-tab').textContent = t('openFolderTab')
  $('open-folder-tab').title = t('openFolderTab')
  renderTabs()
  els.fontKicker.textContent = t('font')
  els.tabPlaylist.parentElement.setAttribute('aria-label', t('listKind'))
  els.labelPlaylist.textContent = t('list')
  els.labelFavorites.textContent = t('favorites')
  els.permText.textContent = t('perm')
  $('perm-btn').textContent = t('permBtn')
    $('list-beside').textContent = t('openBeside')
  $('list-folder-beside').textContent = t('openFolderBeside')
  $('pill-reset').textContent = t('resetColumn')
  paintPillImmerse()
  paintSettings()
  paintReadChrome()
  for (const close of document.querySelectorAll('.pill-x')) close.setAttribute('aria-label', t('paneClose'))
  layoutApi.applyLayoutText()
  buildFontMenu()
  paintFontChoice(presetById(localStorage.getItem('mdreader.font') || 'pretendard'))
  paintAppMenu()
  renderList()
  if (!state.currentId) activeView()?.reader.clear()
}

setReaderTheme(themeById(knownTheme(document.documentElement.dataset.theme)).night ? 'dark' : 'light')
applyLanguage()
chooseFont(localStorage.getItem('mdreader.font') || 'pretendard', false)

els.fontPreset.addEventListener('click', async () => {
  const willOpen = els.fontMenu.hidden
  if (!willOpen) {
    closeFontMenu()
    return
  }
  els.fontMenu.hidden = false
  els.fontPreset.setAttribute('aria-expanded', 'true')
  await Promise.all(FONT_PRESETS.map((preset) => preset.load?.()))
})

els.fontMenu.addEventListener('click', (event) => {
  const option = event.target.closest('[data-font]')
  if (!option) return
  closeFontMenu()
  chooseFont(option.dataset.font, true)
})

document.addEventListener('click', (event) => {
  if (!event.target.closest('.font-row')) closeFontMenu()
})

els.lang.addEventListener('click', (event) => {
  event.stopPropagation()
  closeFontMenu()
  const fly = $('menu-flyout')
  if (!fly.hidden && fly.dataset.anchor === 'rail') {
    hideFlyout()
    return
  }
  closeAppMenu()
  showFlyout('lang', els.lang, 'rail')
})

els.theme.addEventListener('click', (event) => {
  event.stopPropagation()
  closeFontMenu()
  const fly = $('menu-flyout')
  if (!fly.hidden && fly.dataset.kind === 'theme' && fly.dataset.anchor === 'rail') {
    hideFlyout()
    return
  }
  closeAppMenu()
  showFlyout('theme', els.theme, 'rail')
})

$('app-menu').addEventListener('click', (event) => {
  const flyRow = event.target.closest('[data-flyout]')
  if (flyRow) {
    showFlyout(flyRow.dataset.flyout, flyRow, 'menu')
    return
  }
  const cmd = event.target.closest('[data-cmd]')?.dataset.cmd
  if (!cmd) return
  if (cmd === 'files') { closeAppMenu(); openFiles(); return }
  if (cmd === 'folder') { closeAppMenu(); openFolder(); return }
  if (cmd === 'folder-tab') { closeAppMenu(); openFolder({ newTab: true }); return }
  if (cmd === 'copy') { closeAppMenu(); copyOpenDocuments(); return }
  if (cmd === 'clear') {
    if (!menuClearTimer) { armMenuClear(); return }
    closeAppMenu()
    clearPlaylist()
  }
})

$('app-menu').addEventListener('pointerover', (event) => {
  const row = event.target.closest('[data-flyout]')
  if (row) showFlyout(row.dataset.flyout, row, 'menu')
  else hideFlyout()
})

$('app-menu').addEventListener('pointerleave', (event) => {
  if (event.relatedTarget?.closest?.('#menu-flyout')) return
  hideFlyout()
})

$('menu-flyout').addEventListener('pointerleave', (event) => {
  if (event.relatedTarget?.closest?.('#app-menu, #menu-flyout')) return
  hideFlyout()
})

$('menu-flyout').addEventListener('click', (event) => {
  const font = event.target.closest('[data-font]')
  if (font) {
    closeAppMenu()
    chooseFont(font.dataset.font, true)
    return
  }
  const theme = event.target.closest('[data-theme-id]')
  if (theme) {
    closeAppMenu()
    applyTheme(theme.dataset.themeId, true)
    return
  }
  const next = event.target.closest('[data-lang]')
  if (!next) return
  closeAppMenu()
  setLang(next.dataset.lang)
  applyLanguage()
})

$('app-menu').addEventListener('contextmenu', (event) => event.preventDefault())
$('menu-flyout').addEventListener('contextmenu', (event) => event.preventDefault())

$('app-menu').addEventListener('keydown', (event) => {
  const row = event.target.closest('[data-flyout]')
  if (event.key === 'ArrowRight' && row) {
    event.preventDefault()
    showFlyout(row.dataset.flyout, row, 'menu')
    $('menu-flyout').querySelector('button')?.focus()
  }
})

$('menu-flyout').addEventListener('keydown', (event) => {
  if (event.key !== 'ArrowLeft') return
  event.preventDefault()
  const back = $('app-menu').querySelector('.is-open')
  hideFlyout()
  if (!$('app-menu').hidden) back?.focus()
})

function settingsOpen() {
  return document.documentElement.dataset.settings !== 'false'
}

function paintSettings() {
  const open = settingsOpen()
  const button = $('settings-toggle')
  if (!button) return
  const label = open ? t('settingsHide') : t('settingsShow')
  button.title = label
  button.setAttribute('aria-label', label)
  button.setAttribute('aria-expanded', open ? 'true' : 'false')
}

function toggleSettings() {
  const next = !settingsOpen()
  document.documentElement.dataset.settings = next ? 'true' : 'false'
  localStorage.setItem('mdreader.settings', next ? 'true' : 'false')
  paintSettings()
}

function paintReadChrome() {
  const open = layoutApi.layout.railOpen !== false
  const listLabel = open ? t('listClose') : t('listOpen')
  const toggle = $('rail-toggle')
  toggle.title = listLabel
  toggle.setAttribute('aria-label', listLabel)
  toggle.setAttribute('aria-pressed', open ? 'true' : 'false')
  $('menu-list').textContent = listLabel
  const fold = $('rail-fold')
  fold.title = t('listClose')
  fold.setAttribute('aria-label', t('listClose'))
  const reveal = $('rail-reveal')
  reveal.title = t('listOpen')
  reveal.setAttribute('aria-label', t('listOpen'))
  els.pagerPrev.title = t('prevName')
  els.pagerNext.title = t('nextName')
  els.pagerPrev.setAttribute('aria-label', t('prevName'))
  els.pagerNext.setAttribute('aria-label', t('nextName'))
  $('menu-prev').textContent = t('prevName')
  $('menu-next').textContent = t('nextName')
  for (const pill of document.querySelectorAll('.column-pill')) {
    pill.title = t('sheetGripTitle')
    pill.setAttribute('aria-label', t('sheetGripAria'))
  }
  const resizeLabel = t('resizeTitle', { n: 980 })
  const widthLabel = t('widthAria', { n: 980 })
  for (const edge of document.querySelectorAll('.pane-edge')) {
    edge.title = resizeLabel
    edge.setAttribute('aria-label', widthLabel)
  }
  placeDocScroll()
}

function toggleList() {
  layoutApi.toggleRail()
  if (layoutApi.layout.railOpen !== false) $('stage-wrap').classList.remove('list-hot')
  layoutFrames()
  paintReadChrome()
}

function hideMenus() {
  $('tab-menu').hidden = true
  $('list-menu').hidden = true
  $('pill-menu').hidden = true
  $('read-menu').hidden = true
  closeAppMenu()
}

function disarmMenuClear() {
  clearTimeout(menuClearTimer)
  menuClearTimer = 0
}

function langChoice(id) {
  return LANGS.find((item) => item.id === id) || LANGS[0]
}

function menuTick() {
  const tick = document.createElement('i')
  tick.className = 'tick'
  tick.setAttribute('aria-hidden', 'true')
  return tick
}

function paintAppMenu() {
  const menu = $('app-menu')
  const labels = {
    files: t('openFiles'),
    folder: t('openFolder'),
    'folder-tab': t('openFolderTab'),
    copy: t('copy'),
    clear: menuClearTimer ? t('clearNote') : t('clear'),
  }
  for (const [cmd, text] of Object.entries(labels)) {
    const button = menu.querySelector(`[data-cmd="${cmd}"]`)
    button.textContent = text
    if (cmd === 'copy') {
      button.disabled = copying || state.playlist.length === 0
      button.title = t('copyTitle')
    }
    if (cmd === 'clear') {
      button.disabled = state.playlist.length === 0
      button.classList.toggle('danger', menuClearTimer !== 0)
    }
  }
  const theme = menu.querySelector('[data-flyout="theme"]')
  theme.querySelector('[data-label]').textContent = t('themeTitle')
  theme.querySelector('[data-value]').textContent = t(themeById(knownTheme(document.documentElement.dataset.theme)).name)
  const font = menu.querySelector('[data-flyout="font"]')
  font.querySelector('[data-label]').textContent = t('font')
  font.querySelector('[data-value]').textContent = presetById(localStorage.getItem('mdreader.font') || 'pretendard').label
  const language = menu.querySelector('[data-flyout="lang"]')
  language.querySelector('[data-label]').textContent = t('langTitle')
  language.querySelector('[data-value]').textContent = langChoice(getLang()).name
}

function hideFlyout() {
  const fly = $('menu-flyout')
  fly.hidden = true
  fly.replaceChildren()
  delete fly.dataset.kind
  delete fly.dataset.anchor
  for (const row of $('app-menu').querySelectorAll('[data-flyout]')) row.classList.remove('is-open')
}

function closeAppMenu() {
  disarmMenuClear()
  $('app-menu').hidden = true
  hideFlyout()
  $('tab-drop')?.setAttribute('aria-expanded', 'false')
}

function placeMenu(menu, anchor, beside) {
  const pad = 8
  const width = menu.offsetWidth
  const height = menu.offsetHeight
  const rect = anchor.getBoundingClientRect()
  let left = beside ? rect.right - 4 : rect.left
  let top = beside ? rect.top : rect.bottom + 4
  if (left + width > window.innerWidth - pad) {
    left = beside ? rect.left - width + 4 : window.innerWidth - width - pad
  }
  if (top + height > window.innerHeight - pad) {
    top = beside ? window.innerHeight - height - pad : rect.top - height - 4
  }
  menu.style.left = `${Math.max(pad, left)}px`
  menu.style.top = `${Math.max(pad, top)}px`
}

function showFlyout(kind, anchor, source) {
  const fly = $('menu-flyout')
  const from = source || 'menu'
  if (!fly.hidden && fly.dataset.kind === kind && fly.dataset.anchor === from && anchor.classList.contains('is-open')) return
  fly.dataset.kind = kind
  fly.dataset.anchor = from
  fly.replaceChildren()
  if (kind === 'theme') {
    const current = knownTheme(document.documentElement.dataset.theme)
    for (const item of THEMES) {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.themeId = item.id
      button.setAttribute('aria-checked', item.id === current ? 'true' : 'false')
      const label = document.createElement('span')
      label.textContent = t(item.name)
      button.append(label)
      if (item.id === current) button.append(menuTick())
      fly.append(button)
    }
  } else if (kind === 'font') {
    const current = localStorage.getItem('mdreader.font') || 'pretendard'
    for (const preset of FONT_PRESETS) {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.font = preset.id
      button.title = `${preset.label} · ${t(preset.note)}`
      button.style.fontFamily = preset.family
      button.setAttribute('aria-checked', preset.id === current ? 'true' : 'false')
      const label = document.createElement('span')
      label.textContent = preset.label
      button.append(label)
      if (preset.id === current) button.append(menuTick())
      fly.append(button)
    }
    Promise.all(FONT_PRESETS.map((preset) => preset.load?.()))
  } else {
    const current = getLang()
    for (const choice of LANGS) {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.lang = choice.id
      button.setAttribute('aria-checked', choice.id === current ? 'true' : 'false')
      const label = document.createElement('span')
      label.textContent = choice.name
      button.append(label)
      if (choice.id === current) button.append(menuTick())
      fly.append(button)
    }
  }
  fly.hidden = false
  for (const row of $('app-menu').querySelectorAll('[data-flyout]')) {
    row.classList.toggle('is-open', row === anchor)
  }
  placeMenu(fly, anchor, true)
}

function openAppMenu() {
  $('tab-menu').hidden = true
  $('list-menu').hidden = true
  $('read-menu').hidden = true
  closeFontMenu()
  disarmMenuClear()
  paintAppMenu()
  const menu = $('app-menu')
  menu.hidden = false
  const anchor = $('tab-drop')
  if (anchor) placeMenu(menu, anchor, false)
  anchor?.setAttribute('aria-expanded', 'true')
}

function armMenuClear() {
  menuClearTimer = setTimeout(() => {
    menuClearTimer = 0
    if (!$('app-menu').hidden) paintAppMenu()
  }, 4000)
  paintAppMenu()
}

function showReadMenu(x, y) {
  hideMenus()
  paintPager()
  paintReadChrome()
  const menu = $('read-menu')
  menu.hidden = false
  const pad = 8
  const width = menu.offsetWidth
  const height = menu.offsetHeight
  menu.style.left = `${Math.max(pad, Math.min(x, window.innerWidth - width - pad))}px`
  menu.style.top = `${Math.max(pad, Math.min(y, window.innerHeight - height - pad))}px`
}

els.pagerPrev.addEventListener('click', () => step(-1))
els.pagerNext.addEventListener('click', () => step(1))
$('rail-toggle').addEventListener('click', toggleList)
$('menu-list').addEventListener('click', () => {
  $('read-menu').hidden = true
  toggleList()
})
function stepFromMenu(delta) {
  $('read-menu').hidden = true
  if (readMenuPane) activatePane(readMenuPane)
  step(delta)
}
$('menu-prev').addEventListener('click', () => stepFromMenu(-1))
$('menu-next').addEventListener('click', () => stepFromMenu(1))
$('read-menu').addEventListener('contextmenu', (event) => event.preventDefault())
const stageWrap = $('stage-wrap')
let chromeTimer = 0
let listHotTimer = 0
function showChrome(on) {
  stageWrap.classList.toggle('chrome-hot', on)
}
function showListHot(on) {
  stageWrap.classList.toggle('list-hot', on)
}
stageWrap.addEventListener('pointermove', (event) => {
  const top = event.clientY - stageWrap.getBoundingClientRect().top
  const onChrome = event.target.closest('.column-pill, .grip-bar')
  if (top < 72 || onChrome) {
    clearTimeout(chromeTimer)
    showChrome(true)
  } else if (stageWrap.classList.contains('chrome-hot')) {
    clearTimeout(chromeTimer)
    chromeTimer = setTimeout(() => showChrome(false), 320)
  }
  const railClosed = document.documentElement.dataset.railOpen === 'false' && !document.documentElement.classList.contains('is-immersed')
  const inBand = event.clientY < titleScrollBottom(event.clientX) || event.target.closest('#rail-reveal')
  if (railClosed && inBand) {
    clearTimeout(listHotTimer)
    showListHot(true)
  } else if (stageWrap.classList.contains('list-hot')) {
    clearTimeout(listHotTimer)
    listHotTimer = setTimeout(() => showListHot(false), 320)
  }
})
stageWrap.addEventListener('pointerleave', () => {
  clearTimeout(chromeTimer)
  chromeTimer = setTimeout(() => showChrome(false), 320)
  clearTimeout(listHotTimer)
  listHotTimer = setTimeout(() => showListHot(false), 320)
})
window.addEventListener('resize', () => layoutFrames())
let listMenuId = null
let listMenuIds = null
function placeListMenu(x, y) {
  const menu = $('list-menu')
  menu.hidden = false
  const pad = 8
  const width = menu.offsetWidth
  const height = menu.offsetHeight
  menu.style.left = `${Math.max(pad, Math.min(x, window.innerWidth - width - pad))}px`
  menu.style.top = `${Math.max(pad, Math.min(y, window.innerHeight - height - pad))}px`
}
els.list.addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.row')
  const head = event.target.closest('.drawer-head')
  if (row && !event.target.closest('[data-action]')) {
    event.preventDefault()
    event.stopPropagation()
    listMenuId = row.dataset.id
    listMenuIds = null
    $('list-beside').hidden = false
    $('list-folder-beside').hidden = true
    hideMenus()
    placeListMenu(event.clientX, event.clientY)
    return
  }
  if (!head) return
  const drawer = head.closest('.drawer')
  const ids = [...drawer.querySelectorAll('.row')].map((item) => item.dataset.id).filter((id) => state.entries.has(id))
  if (!ids.length) return
  event.preventDefault()
  event.stopPropagation()
  listMenuId = null
  listMenuIds = ids
  $('list-beside').hidden = true
  $('list-folder-beside').hidden = false
  hideMenus()
  placeListMenu(event.clientX, event.clientY)
})
$('list-menu').addEventListener('contextmenu', (event) => event.preventDefault())
$('list-beside').addEventListener('click', () => {
  $('list-menu').hidden = true
  if (listMenuId) openEntry(listMenuId, { beside: true })
})
$('list-folder-beside').addEventListener('click', () => {
  $('list-menu').hidden = true
  if (listMenuIds) openIdsBeside(listMenuIds)
})
$('close-beside').addEventListener('click', closeBeside)
$('close-beside-list').addEventListener('click', closeBeside)
els.stage.addEventListener('click', (event) => {
  const close = event.target.closest('.pill-x')
  if (close) {
    closePane(close.closest('.sheet')?.dataset.pane)
    return
  }
  const pill = event.target.closest('.column-pill')
  if (!pill || pill.dataset.dragged === 'true') return
  activatePane(pill.closest('.sheet')?.dataset.pane)
})
function trackPointer(event, target, onMove, prevent = true, onEnd) {
  if (prevent) event.preventDefault()
  target.classList.add('dragging')
  let ended = false
  const move = (ev) => {
    if (ev.pointerId !== event.pointerId) return
    onMove(ev)
  }
  const up = (ev) => {
    if (ended || ev.pointerId !== event.pointerId) return
    ended = true
    target.classList.remove('dragging')
    window.removeEventListener('pointermove', move)
    window.removeEventListener('pointerup', up)
    window.removeEventListener('pointercancel', up)
    onEnd?.()
    saveLists()
  }
  window.addEventListener('pointermove', move)
  window.addEventListener('pointerup', up)
  window.addEventListener('pointercancel', up)
}

els.stage.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  const join = event.target.closest('.pane-join')
  if (join) {
    const left = active.panes.find((pane) => pane.id === join.dataset.left)
    const right = active.panes.find((pane) => pane.id === join.dataset.right)
    if (!left || !right) return
    const origin = event.clientX
    const leftWidth = left.width
    const rightWidth = right.width
    trackPointer(event, join, (ev) => {
      let delta = ev.clientX - origin
      let nextLeft = leftWidth + delta
      let nextRight = rightWidth - delta
      if (nextLeft < SPLIT_MIN) {
        nextLeft = SPLIT_MIN
        nextRight = leftWidth + rightWidth - SPLIT_MIN
      }
      if (nextRight < SPLIT_MIN) {
        nextRight = SPLIT_MIN
        nextLeft = leftWidth + rightWidth - SPLIT_MIN
      }
      left.width = nextLeft
      right.width = nextRight
      right.x = left.x + left.width
      layoutFrames()
    })
    return
  }
  const edge = event.target.closest('.pane-edge')
  if (edge && !edge.hidden) {
    const sheet = edge.closest('.sheet')
    const pane = active.panes.find((item) => item.id === sheet?.dataset.pane)
    if (!pane) return
    const origin = event.clientX
    const startWidth = pane.width
    const startLeft = pane.x
    const growRight = edge.classList.contains('e')
    if (active.panes.length === 1) {
      trackPointer(event, edge, (ev) => {
        const next = layoutApi.snapEdge(growRight ? 'e' : 'w', {
          originX: origin,
          left: startLeft,
          width: startWidth,
        }, ev.clientX, stageWidth())
        layoutApi.layout.columnWidth = next.width
        layoutApi.layout.columnAnchor = next.anchor
        layoutFrames()
        layoutApi.showFloater(ev.clientX, ev.clientY, next.label)
      }, true, () => {
        layoutApi.endGesture()
        layoutApi.commit()
      })
      return
    }
    trackPointer(event, edge, (ev) => {
      const delta = ev.clientX - origin
      if (growRight) pane.width = Math.max(SPLIT_MIN, Math.round(startWidth + delta))
      else {
        const next = Math.max(SPLIT_MIN, Math.round(startWidth - delta))
        pane.x = Math.max(0, startLeft + (startWidth - next))
        pane.width = next
      }
      layoutFrames()
    })
    return
  }
  const name = event.target.closest('.column-pill')
  if (!name || event.target.closest('.pill-x')) return
  const sheet = name.closest('.sheet')
  const pane = active.panes.find((item) => item.id === sheet?.dataset.pane)
  if (!pane) return
  name.dataset.dragged = 'false'
  const origin = event.clientX
  const startLeft = pane.x
  const startWidth = pane.width
  if (active.panes.length === 1) {
    trackPointer(event, name, (ev) => {
      if (Math.abs(ev.clientX - origin) > 3) name.dataset.dragged = 'true'
      const next = layoutApi.snapPosition(startLeft + (ev.clientX - origin), startWidth, stageWidth())
      layoutApi.layout.columnAnchor = next.anchor
      layoutFrames()
      layoutApi.placeGuides(next.guide)
      layoutApi.showFloater(ev.clientX, ev.clientY, next.label)
    }, false, () => {
      layoutApi.endGesture()
      layoutApi.commit()
    })
    return
  }
  trackPointer(event, name, (ev) => {
    if (Math.abs(ev.clientX - origin) > 3) name.dataset.dragged = 'true'
    pane.x = Math.max(0, startLeft + (ev.clientX - origin))
    stickPane(pane)
    if (pane.x < 0) pane.x = 0
    layoutFrames()
  }, false)
})
els.stage.addEventListener('dblclick', (event) => {
  const pill = event.target.closest('.column-pill')
  if (!pill || event.target.closest('.pill-x') || pill.dataset.dragged === 'true') return
  event.preventDefault()
  const paneId = pill.closest('.sheet')?.dataset.pane
  if (paneId) toggleImmersion(paneId)
})
function paintPillImmerse() {
  const button = $('pill-immerse')
  if (!button) return
  const on = Boolean(pillMenuPane && immersedId === pillMenuPane)
  button.replaceChildren(document.createTextNode(t('immerse')))
  button.setAttribute('aria-checked', on ? 'true' : 'false')
  if (on) button.append(menuTick())
}

function showPillMenu(x, y) {
  hideMenus()
  $('pill-reset').textContent = t('resetColumn')
  paintPillImmerse()
  const menu = $('pill-menu')
  menu.hidden = false
  const pad = 8
  menu.style.left = `${Math.max(pad, Math.min(x, window.innerWidth - menu.offsetWidth - pad))}px`
  menu.style.top = `${Math.max(pad, Math.min(y, window.innerHeight - menu.offsetHeight - pad))}px`
}
function resetFromMenu() {
  const pane = active.panes.find((item) => item.id === pillMenuPane) || activePane()
  if (!pane) return
  if (active.panes.length === 1 || immersedId === pane.id) {
    layoutApi.resetColumn()
    layoutFrames()
    saveLists()
    return
  }
  pane.width = 980
  layoutFrames()
  saveLists()
}
els.stage.addEventListener('keydown', (event) => {
  const pill = event.target.closest?.('.column-pill')
  if (!pill) return
  const amount = event.shiftKey ? 80 : 24
  if (active.panes.length === 1) {
    if (event.key === 'Home') {
      event.preventDefault()
      layoutApi.resetColumn()
      layoutFrames()
      saveLists()
      return
    }
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
    event.preventDefault()
    const box = layoutApi.columnBox()
    const free = Math.max(0, stageWidth() - box.width)
    const left = Math.min(free, Math.max(0, box.x + (event.key === 'ArrowLeft' ? -amount : amount)))
    layoutApi.layout.columnAnchor = free === 0 ? 0.5 : left / free
    layoutApi.commit()
    layoutFrames()
    saveLists()
    return
  }
  const moved = active.panes.find((item) => item.id === pill.closest('.sheet')?.dataset.pane)
  if (!moved || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
  event.preventDefault()
  moved.x = Math.max(0, moved.x + (event.key === 'ArrowLeft' ? -amount : amount))
  stickPane(moved)
  layoutFrames()
  saveLists()
})
els.stage.addEventListener('contextmenu', (event) => {
  const pill = event.target.closest('.column-pill')
  if (pill && !event.target.closest('.pill-x')) {
    event.preventDefault()
    event.stopPropagation()
    pillMenuPane = pill.closest('.sheet')?.dataset.pane || null
    showPillMenu(event.clientX, event.clientY)
    return
  }
  event.preventDefault()
  const sheet = event.target.closest('.sheet')
  readMenuPane = sheet && !sheet.classList.contains('is-parked') ? sheet.dataset.pane : null
  showReadMenu(event.clientX, event.clientY)
})
$('pill-menu').addEventListener('contextmenu', (event) => event.preventDefault())
$('pill-immerse').addEventListener('click', () => {
  $('pill-menu').hidden = true
  if (pillMenuPane) toggleImmersion(pillMenuPane)
})
$('pill-reset').addEventListener('click', () => {
  $('pill-menu').hidden = true
  resetFromMenu()
})
$('open-files').addEventListener('click', openFiles)
$('open-folder').addEventListener('click', () => openFolder())
$('open-folder-tab').addEventListener('click', () => openFolder({ newTab: true }))
$('tabs').addEventListener('click', (event) => {
  if (event.target.id === 'tab-drop' || event.target.closest('#tab-drop')) {
    event.stopPropagation()
    if ($('app-menu').hidden) openAppMenu()
    else closeAppMenu()
    return
  }
  if (event.target.id === 'tab-add') {
    closeAppMenu()
    createTab()
    return
  }
  const tab = event.target.closest('[data-tab]')
  if (!tab) return
  if (event.target.dataset.action === 'close') {
    closeTab(tab.dataset.tab)
    return
  }
  activateTab(tab.dataset.tab)
})
$('tabs').addEventListener('dblclick', (event) => {
  const tab = event.target.closest('[data-tab]')
  if (!tab || event.target.dataset.action === 'close') return
  beginRename(tab.dataset.tab)
})
$('tabs').addEventListener('contextmenu', (event) => {
  const tab = event.target.closest('[data-tab]')
  if (!tab) return
  event.preventDefault()
  showTabMenu(tab.dataset.tab, event.clientX, event.clientY)
})
$('tab-duplicate').addEventListener('click', () => {
  $('tab-menu').hidden = true
  if (menuTab) duplicateTab(menuTab)
})
$('tab-close-menu').addEventListener('click', () => {
  $('tab-menu').hidden = true
  if (menuTab) closeTab(menuTab)
})
document.addEventListener('click', (event) => {
  if (event.target.closest('#read-menu, #tab-menu, #list-menu, #pill-menu, #app-menu, #menu-flyout, #lang, #theme')) return
  hideMenus()
})
$('win-min').addEventListener('click', () => hostPost({ command: 'minimize' }))
$('win-max').addEventListener('click', () => hostPost({ command: 'maximize' }))
$('win-close').addEventListener('click', () => hostPost({ command: 'close' }))
$('settings-toggle').addEventListener('click', toggleSettings)
$('rail-fold').addEventListener('click', toggleList)
$('rail-reveal').addEventListener('click', toggleList)
document.addEventListener('dragstart', (event) => {
  if (event.target.closest('button, .title, .drawer-name, .pill-title, .tab-name')) event.preventDefault()
})
els.copyDocs.addEventListener('click', copyOpenDocuments)
els.clear.addEventListener('click', askClear)
$('clear-yes').addEventListener('click', clearPlaylist)
$('clear-no').addEventListener('click', cancelConfirm)
$('perm-btn').addEventListener('click', grantPermission)
els.tabPlaylist.addEventListener('click', () => setMode('playlist'))
els.tabFavorites.addEventListener('click', () => setMode('favorites'))

window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeFontMenu()
    cancelConfirm()
    hideMenus()
  }
  if (!hostApi && event.ctrlKey && !event.altKey) {
    const key = event.key.toLowerCase()
    if (key === 't') { event.preventDefault(); createTab() }
    else if (key === 'w' && !event.target.closest('input, textarea')) { event.preventDefault(); closeTab(active.id) }
    else if (event.key === 'Tab') { event.preventDefault(); cycleTabs(event.shiftKey ? -1 : 1) }
    else if (key === 'r') event.preventDefault()
  }
  if (event.key === 'F5') event.preventDefault()
  if (!event.altKey) return
  if (event.key === 'ArrowDown') {
    event.preventDefault()
    step(1)
  } else if (event.key === 'ArrowUp') {
    event.preventDefault()
    step(-1)
  }
})

let scrollTimer = 0
els.stage.addEventListener('scroll', (event) => {
  const scroller = event.target
  if (!scroller.classList?.contains('pane-scroll')) return
  if (restoring) return
  const pane = active.panes.find((item) => item.id === scroller.closest('.sheet')?.dataset.pane)
  if (!pane?.entryId) return
  userScrolledPanes.add(pane.id)
  const map = active.mode === 'favorites' ? active.favoriteScroll : active.scroll
  map[pane.entryId] = scroller.scrollTop
  clearTimeout(scrollTimer)
  scrollTimer = setTimeout(saveLists, 400)
}, { capture: true, passive: true })

bindReorder()
syncPanes()
mountOverlayScroll(els.list, els.rail, 'y')
mountOverlayScroll(els.stage, $('stage-wrap'), 'y')
bindDocScroll()
activeView()?.reader.clear()
document.addEventListener('visibilitychange', () => {
  armWatch()
  if (!document.hidden) {
    refreshCurrent()
    refreshFolders()
  }
})
window.addEventListener('focus', () => {
  refreshCurrent()
  refreshFolders()
})

function rootsToScan() {
  const ids = new Set(Object.keys(active.seen || {}))
  for (const id of active.playlist) {
    const entry = state.entries.get(id)
    if (entry?.rootKey) ids.add(entry.rootKey)
  }
  return [...ids].map((id) => state.roots.get(id)).filter(Boolean)
}

function tabLabel(tab) {
  if (tab.nameLocked && tab.name) return tab.name
  for (const id of tab.playlist) {
    const entry = state.entries.get(id)
    const root = entry?.rootKey && state.roots.get(entry.rootKey)
    if (root?.name) return root.name
  }
  const first = state.entries.get(tab.playlist[0])
  if (first) return labelOf(first)
  return tab.name || t('emptyTab')
}

function cleanTab(tab) {
  let dirty = false
  const playlist = tab.playlist.filter((id) => state.entries.has(id))
  if (playlist.length !== tab.playlist.length) dirty = true
  tab.playlist = playlist
  for (const id of Object.keys(tab.scroll)) {
    if (!tab.playlist.includes(id)) {
      delete tab.scroll[id]
      dirty = true
    }
  }
  if (!state.entries.has(tab.selectedId)) {
    const next = tab.playlist[0] || null
    if (tab.selectedId !== next) dirty = true
    tab.selectedId = next
  }
  const panes = (tab.panes || []).filter((pane) => !pane.entryId || state.entries.has(pane.entryId))
  if (panes.length !== (tab.panes || []).length) dirty = true
  tab.panes = panes
  if (!tab.panes.length) {
    tab.panes = [{ id: crypto.randomUUID(), entryId: null, width: 0, x: null }]
    dirty = true
  }
  if (!tab.panes.some((pane) => pane.id === tab.activePaneId)) {
    tab.activePaneId = tab.panes[0].id
    dirty = true
  }
  const pane = tab.panes.find((item) => item.id === tab.activePaneId) || tab.panes[0]
  if (!pane.entryId && tab.mode !== 'favorites' && state.entries.has(tab.selectedId)) {
    pane.entryId = tab.selectedId
    dirty = true
  }
  if (tab.currentId !== pane.entryId) dirty = true
  tab.currentId = pane.entryId
  const seen = {}
  for (const [id, paths] of Object.entries(tab.seen || {})) {
    if (state.roots.has(id) && Array.isArray(paths) && paths.length) seen[id] = paths
  }
  if (Object.keys(tab.seen || {}).length !== Object.keys(seen).length) dirty = true
  tab.seen = seen
  return dirty
}

function renderTabs() {
  const bar = $('tabs')
  if (!bar) return
  bar.replaceChildren()
  for (const tab of state.tabs) {
    const button = document.createElement('div')
    button.className = `tab${tab.id === active.id ? ' is-active' : ''}`
    button.dataset.tab = tab.id
    button.setAttribute('role', 'tab')
    button.setAttribute('aria-selected', tab.id === active.id ? 'true' : 'false')
    const name = document.createElement('span')
    name.className = 'tab-name'
    name.textContent = tabLabel(tab)
    const close = document.createElement('button')
    close.type = 'button'
    close.className = 'tab-x'
    close.dataset.action = 'close'
    close.setAttribute('aria-label', t('tabClose'))
    close.textContent = '×'
    button.append(name, close)
    bar.append(button)
  }
  const add = document.createElement('button')
  add.type = 'button'
  add.id = 'tab-add'
  add.setAttribute('aria-label', t('tabAdd'))
  add.textContent = '+'
  const drop = document.createElement('button')
  drop.type = 'button'
  drop.id = 'tab-drop'
  drop.setAttribute('aria-haspopup', 'menu')
  drop.setAttribute('aria-expanded', $('app-menu').hidden ? 'false' : 'true')
  drop.setAttribute('aria-label', t('tabMenu'))
  drop.innerHTML = ICONS.chevron
  bar.append(add, drop)
  $('tab-duplicate').textContent = t('tabDuplicate')
  $('tab-close-menu').textContent = t('tabCloseMenu')
  $('win-min').setAttribute('aria-label', t('winMin'))
  $('win-max').setAttribute('aria-label', t('winMax'))
  $('win-close').setAttribute('aria-label', t('winClose'))
}

async function activateTab(id) {
  if (!id || id === active.id) return
  rememberScroll()
  immersedId = null
  immerseBackup = null
  document.documentElement.classList.remove('is-immersed')
  const next = state.tabs.find((tab) => tab.id === id)
  if (!next) return
  active = next
  state.activeTabId = next.id
  diskObserver?.disconnect?.()
  diskObserver = null
  renderTabs()
  saveLists()
  await presentPanes()
  refreshFolders()
}

async function createTab() {
  const tab = blankTab()
  const index = Math.max(0, state.tabs.findIndex((item) => item.id === active.id))
  state.tabs.splice(index + 1, 0, tab)
  await activateTab(tab.id)
}

async function closeTab(id) {
  const index = state.tabs.findIndex((tab) => tab.id === id)
  if (index < 0) return
  if (state.tabs.length === 1) {
    immersedId = null
    immerseBackup = null
    document.documentElement.classList.remove('is-immersed')
    const fresh = blankTab()
    state.tabs = [fresh]
    active = fresh
    state.activeTabId = fresh.id
    syncPanes()
    activeView()?.reader.clear()
    renderTabs()
    renderList()
    await saveLists()
    await gcRoots()
    return
  }
  const closing = state.tabs[index]
  state.tabs.splice(index, 1)
  if (closing.id === active.id) {
    const neighbor = state.tabs[index] || state.tabs[index - 1]
    active = neighbor
    state.activeTabId = neighbor.id
    renderTabs()
    await presentPanes()
  } else {
    renderTabs()
  }
  await saveLists()
  await gcRoots()
}

function duplicateTab(id) {
  const tab = state.tabs.find((item) => item.id === id) || active
  const panes = tab.panes.map((pane) => ({ ...pane, id: crypto.randomUUID() }))
  const activeIndex = Math.max(0, tab.panes.findIndex((pane) => pane.id === tab.activePaneId))
  const copy = blankTab({
    ...tab,
    id: undefined,
    name: t('tabCopy', { name: tabLabel(tab) }),
    nameLocked: true,
    playlist: tab.playlist.slice(),
    panes,
    activePaneId: panes[activeIndex].id,
    scroll: { ...tab.scroll },
    favoriteScroll: { ...tab.favoriteScroll },
    seen: { ...tab.seen },
  })
  const index = state.tabs.findIndex((item) => item.id === tab.id)
  state.tabs.splice(index + 1, 0, copy)
  activateTab(copy.id)
}

function focusOrCreateEmpty() {
  if (!active.playlist.length && !active.currentId) {
    renderTabs()
    return
  }
  createTab()
}

function cycleTabs(delta) {
  const index = state.tabs.findIndex((tab) => tab.id === active.id)
  const next = state.tabs[(index + delta + state.tabs.length) % state.tabs.length]
  if (next) activateTab(next.id)
}

let menuTab = null
function showTabMenu(id, x, y) {
  menuTab = id
  hideMenus()
  const menu = $('tab-menu')
  menu.hidden = false
  menu.style.left = `${x}px`
  menu.style.top = `${y}px`
}

function beginRename(id) {
  const tab = state.tabs.find((item) => item.id === id)
  const node = document.querySelector(`[data-tab="${id}"] .tab-name`)
  if (!tab || !node) return
  const input = document.createElement('input')
  input.value = tabLabel(tab)
  node.replaceChildren(input)
  input.focus()
  input.select()
  const finish = (save) => {
    if (save) {
      tab.name = input.value.trim() || tabLabel(tab)
      tab.nameLocked = true
      saveLists()
    }
    renderTabs()
  }
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') finish(true)
    if (event.key === 'Escape') finish(false)
  })
  input.addEventListener('blur', () => finish(true))
}

const hostApi = window.chrome?.webview || null
let nativeAvailable = false
let pickPurpose = null
let reconnectRootId = null
const hostQueue = []

function hostPost(message) {
  hostApi?.postMessage(message)
}

function markReconnect(root) {
  if (!root) return
  root.needsReconnect = true
  reconnectRootId = root.id
  els.perm.hidden = false
  els.permText.textContent = t('reconnect')
  $('perm-btn').textContent = t('reconnectBtn')
}

async function applyRebind(rootId, handle) {
  const root = state.roots.get(rootId)
  if (!root || !handle) {
    if (root) markReconnect(root)
    return
  }
  let same = true
  if (root.handle) {
    try { same = await root.handle.isSameEntry(handle) }
    catch { same = true }
  }
  if (!same) {
    hostPost({ command: 'unbind', rootId })
    markReconnect(root)
    notify(t('mismatch'))
    return
  }
  try {
    await handle.entries().next()
  } catch {
    markReconnect(root)
    notify(t('linkFail'))
    return
  }
  root.handle = handle
  root.linked = true
  root.needsReconnect = false
  if (reconnectRootId === root.id) reconnectRootId = null
  await refreshPermission()
  const entry = state.entries.get(state.currentId)
  if (entry?.rootKey === rootId && els.perm.hidden) await presentPanes()
  else renderList()
}

async function acceptPick(handle) {
  const purpose = pickPurpose
  pickPurpose = null
  if (!handle || !purpose) {
    hostPost({ command: 'discard' })
    return
  }
  if (purpose.purpose === 'bind') {
    const root = state.roots.get(purpose.rootId)
    let same = false
    try { same = Boolean(root?.handle) && await root.handle.isSameEntry(handle) }
    catch { same = false }
    if (!root || !same) {
      hostPost({ command: 'discard' })
      notify(t('mismatch'))
      return
    }
    root.handle = handle
    root.linked = true
    root.needsReconnect = false
    if (reconnectRootId === root.id) reconnectRootId = null
    hostPost({ command: 'bind', rootId: root.id })
    await refreshPermission()
    if (active.panes.some((pane) => pane.entryId)) await presentPanes()
    return
  }
  await appendDirectory(handle)
  const root = [...state.roots.values()].find((item) => item.handle === handle)
    || [...state.roots.values()].find((item) => item.linked)
  if (root) {
    root.linked = true
    root.needsReconnect = false
    hostPost({ command: 'bind', rootId: root.id })
  } else {
    hostPost({ command: 'discard' })
  }
}

async function handleHost(event) {
  const data = typeof event.data === 'string' ? JSON.parse(event.data) : (event.data || {})
  if (data.kind === 'native') {
    nativeAvailable = Boolean(data.available)
    return
  }
  if (data.kind === 'rebind') {
    await applyRebind(data.rootId, (event.additionalObjects || [])[0] || null)
    return
  }
  if (data.kind === 'picked') {
    await acceptPick((event.additionalObjects || [])[0] || null)
    return
  }
  if (data.command === 'flush') {
    rememberScroll()
    await saveLists()
    hostPost({ command: saveError ? 'flush-fail' : 'flush-done' })
    return
  }
  if (data.command === 'new-tab') focusOrCreateEmpty()
  if (data.command === 'close-tab' && !document.activeElement?.closest?.('input, textarea')) closeTab(active.id)
  if (data.command === 'cycle') cycleTabs(data.delta || 1)
  if (data.command === 'window' && $('win-max')) {
    $('win-max').setAttribute('aria-label', data.maximized ? t('winRestore') : t('winMax'))
  }
}

function onHostEvent(event) {
  const data = typeof event.data === 'string' ? JSON.parse(event.data) : (event.data || {})
  if (data.kind === 'native') {
    nativeAvailable = Boolean(data.available)
    return
  }
  if (!booted) {
    hostQueue.push(event)
    return
  }
  handleHost(event)
}

if (hostApi) {
  document.documentElement.dataset.host = 'webview'
  hostApi.addEventListener('message', onHostEvent)
}

function requestNativeFolder(purpose, rootId) {
  pickPurpose = { purpose, rootId: rootId || null }
  hostPost({ command: 'pick-folder' })
}

async function openFolder(options = {}) {
  if (options.newTab) await createTab()
  if (nativeAvailable) {
    requestNativeFolder('new')
    return
  }
  if (typeof window.showDirectoryPicker !== 'function') {
    notify(t('folderNeedBrowser'))
    return
  }
  try {
    const dir = await window.showDirectoryPicker()
    await appendDirectory(dir)
  } catch (error) {
    if (error?.name !== 'AbortError') notify(t('folderFail'))
  }
}

async function boot() {
  try {
    const { saved, entries, roots } = await store.loadLibrary()
    for (const root of roots) state.roots.set(root.id, { ...root, linked: false, needsReconnect: false })
    for (const entry of entries) state.entries.set(entry.id, entry)
    const tabs = Array.isArray(saved?.tabs) && saved.tabs.length
      ? saved.tabs.map((tab) => blankTab(tab))
      : [blankTab({
        playlist: saved?.playlist,
        currentId: saved?.currentId,
        selectedId: saved?.currentId,
        mode: saved?.mode,
        scroll: saved?.scroll,
        seen: saved?.seen,
      })]
    let dirty = (saved?.favorites || []).length !== (saved?.favorites || []).filter((id) => state.entries.has(id)).length
    for (const tab of tabs) dirty = cleanTab(tab) || dirty
    state.tabs = tabs
    state.favorites = (saved?.favorites || []).filter((id) => state.entries.has(id))
    const next = tabs.find((tab) => tab.id === saved?.activeTabId) || tabs[0]
    active = next
    state.activeTabId = next.id
    booted = true
    renderTabs()
    paintMode()
    while (hostQueue.length) await handleHost(hostQueue.shift())
    for (const root of state.roots.values()) {
      if (root.linked) watchRoot(root)
    }
    await refreshPermission()
    if (reconnectRootId) markReconnect(state.roots.get(reconnectRootId))
    if (els.perm.hidden) await presentPanes()
    else syncPanes()
    if (dirty) saveLists()
    refreshFolders()
  } finally {
    armWatch()
  }
}

boot().catch(() => {
  syncPanes()
  activeView()?.reader.fail(t('loadFail'))
})
