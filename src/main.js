import 'pretendard/dist/web/variable/pretendardvariable-dynamic-subset.css'
import 'github-markdown-css/github-markdown.css'
import 'highlight.js/styles/github.css'
import './style.css'
import { createStore } from './store.js'
import {
  collectMarkdown,
  isMarkdown,
  itemsFromDataTransfer,
  fileHandleOf,
  readEntryFile,
  sameFile,
  sameFileFast,
} from './files.js'
import { createReader, setReaderFont, setReaderTheme } from './reader.js'
import { loadLayout, mountLayout } from './layout.js'
import { FONT_PRESETS, fontSample, presetById } from './fonts.js'
import { getLang, loadLang, setLang, t } from './i18n.js'

const $ = (id) => document.getElementById(id)

const els = {
  app: $('app'),
  rail: $('rail'),
  railGrip: $('rail-grip'),
  railResizer: $('rail-resizer'),
  stage: $('stage'),
  sheet: $('sheet'),
  sheetGrip: $('sheet-grip'),
  resizeW: $('resize-w'),
  resizeE: $('resize-e'),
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
  railTitle: $('rail-title'),
  clearNote: $('clear-note'),
  fontKicker: $('font-kicker'),
  labelPlaylist: $('label-playlist'),
  labelFavorites: $('label-favorites'),
  permText: $('perm-text'),
}

loadLang()
const layoutApi = mountLayout(els, loadLayout())

const store = createStore()
const state = {
  entries: new Map(),
  roots: new Map(),
  playlist: [],
  favorites: [],
  currentId: null,
  mode: 'playlist',
  scroll: {},
  seen: {},
}

const fresh = new Set()
let openToken = 0
let listToken = 0
let undo = null
let toastTimer = 0
let confirmTimer = 0
let saveChain = Promise.resolve()
let pendingHandles = []

const reader = createReader(els.content, {
  roots: state.roots,
  onMarkdownLink: (path) => openRelative(path),
})

const ICONS = {
  grip: '<svg viewBox="0 0 10 16" width="10" height="14" aria-hidden="true"><path fill="currentColor" d="M1 1h2v2H1zm6 0h2v2H7zM1 7h2v2H1zm6 0h2v2H7zM1 13h2v2H1zm6 0h2v2H7z"/></svg>',
  star: '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path fill="currentColor" d="M8 1.5l1.76 3.57 3.94.57-2.85 2.78.67 3.93L8 10.5l-3.52 1.85.67-3.93L2.3 5.64l3.94-.57L8 1.5z"/></svg>',
  close: '<svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true"><path stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M4 4l8 8M12 4l-8 8"/></svg>',
}

function activeIds() {
  return state.mode === 'favorites' ? state.favorites : state.playlist
}

function labelOf(entry) {
  return entry.name.replace(/\.(md|markdown)$/i, '')
}

function subOf(entry) {
  const path = entry.relativePath || ''
  if (!path.includes('/')) return ''
  return path.split('/').slice(0, -1).join('/')
}

function saveLists() {
  const snapshot = {
    playlist: state.playlist.slice(),
    favorites: state.favorites.slice(),
    currentId: state.currentId,
    mode: state.mode,
    scroll: { ...state.scroll },
    seen: state.seen,
  }
  saveChain = saveChain.then(() => store.setMeta('state', snapshot)).catch(() => {})
  return saveChain
}

function rememberScroll() {
  if (!state.currentId) return
  state.scroll[state.currentId] = els.stage.scrollTop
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

function setMode(mode) {
  state.mode = mode
  els.tabPlaylist.setAttribute('aria-selected', mode === 'playlist' ? 'true' : 'false')
  els.tabFavorites.setAttribute('aria-selected', mode === 'favorites' ? 'true' : 'false')
  saveLists()
  renderList()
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
  const stale = [...state.roots.keys()].filter((id) => !used.has(id))
  for (const id of stale) {
    state.roots.delete(id)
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
  for (const id of removedIds) state.entries.delete(id)
  state.playlist = []
  if (wasViewingQueue) {
    state.currentId = null
    reader.clear()
  }
  await store.deleteEntries(removedIds)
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
  state.entries.delete(id)
  await store.deleteEntries([id])
  await gcRoots()
  if (state.currentId === id) {
    const next = state.playlist[index] ?? state.playlist[index - 1] ?? null
    state.currentId = null
    await saveLists()
    if (next) await openEntry(next)
    else reader.clear()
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
  const sub = document.createElement('span')
  sub.className = 'sub'
  sub.textContent = subOf(entry)
  const actions = document.createElement('span')
  actions.className = 'row-actions'
  const star = iconButton('star', starred ? t('unstar') : t('star'), ICONS.star)
  star.setAttribute('aria-pressed', starred ? 'true' : 'false')
  actions.append(star)
  if (state.mode === 'playlist') {
    actions.append(iconButton('remove', t('remove'), ICONS.close, 'danger'))
  }
  row.append(grip, num, title, sub, actions)
  return row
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
  ids.forEach((id, index) => frag.append(renderRow(id, index, stars.has(id))))
  els.list.replaceChildren(frag)

  const current = els.list.querySelector('[aria-current="true"]')
  current?.scrollIntoView({ block: 'nearest' })

  els.countPlaylist.textContent = state.playlist.length ? String(state.playlist.length) : ''
  els.countFavorites.textContent = state.favorites.length ? String(state.favorites.length) : ''
  els.listEmpty.hidden = ids.length > 0
  els.listEmpty.textContent = state.mode === 'favorites' ? t('emptyFavorites') : t('emptyList')
  els.clear.disabled = state.playlist.length === 0
  els.copyDocs.disabled = copying || state.playlist.length === 0

  const index = ids.indexOf(state.currentId)
  const atStart = index <= 0
  const atEnd = !ids.length || index >= ids.length - 1
  els.pagerPrev.disabled = atStart
  els.pagerNext.disabled = atEnd
}

let copying = false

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
let missingNotified = null
let diskObserver = null
let watchGen = 0

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function openEntry(id) {
  const entry = state.entries.get(id)
  if (!entry) return
  rememberScroll()
  state.currentId = id
  const token = ++openToken
  renderList()
  saveLists()
  els.sheet.setAttribute('aria-busy', 'true')
  try {
    const file = await readEntryFile(entry, state.roots)
    const text = await file.text()
    if (token !== openToken) return
    await reader.show(text, entry, () => token !== openToken)
    if (token !== openToken) return
    els.stage.scrollTop = state.scroll[id] || 0
    shown = { id, mtime: file.lastModified, size: file.size, text }
    missingNotified = null
    retargetWatch(entry)
  } catch (error) {
    if (token !== openToken) return
    shown = null
    retargetWatch(null)
    reader.fail(messageFor(error))
    if (error?.name === 'NotAllowedError') await refreshPermission()
  } finally {
    if (token === openToken) els.sheet.removeAttribute('aria-busy')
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
    const scroll = els.stage.scrollTop
    await reader.show(text, entry, () => token !== openToken || state.currentId !== id)
    if (token !== openToken || state.currentId !== id) return
    els.stage.scrollTop = scroll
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
  if (document.hidden) return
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
    for (const root of state.roots.values()) {
      if (!(await canRead(root.handle))) continue
      let found
      try {
        found = await collectMarkdown(root.handle)
      } catch (error) {
        if (error?.name === 'NotAllowedError') {
          await refreshPermission()
          return
        }
        if (error?.name === 'NotFoundError') {
          for (const path of pathsGone(root.id)) removals.push({ rootId: root.id, path })
          state.seen[root.id] = []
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

    if (removedCurrent) {
      state.currentId = null
      await saveLists()
      const next = neighbor || added[0]?.id || null
      if (next) await openEntry(next)
      else {
        reader.clear()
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

function step(delta) {
  const ids = activeIds()
  if (!ids.length) return
  let index = ids.indexOf(state.currentId)
  if (index < 0) index = delta > 0 ? -1 : ids.length
  const next = ids[index + delta]
  if (next) openEntry(next)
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

async function openFolder() {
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

async function openRelative(path) {
  const current = state.entries.get(state.currentId)
  if (!current?.rootKey || !path) return
  const existing = state.playlist
    .map((id) => state.entries.get(id))
    .find((entry) => entry && entry.rootKey === current.rootKey && entry.relativePath === path)
  if (existing) {
    if (state.mode !== 'playlist') setMode('playlist')
    await openEntry(existing.id)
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
  await openEntry(entry.id)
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
  pendingHandles = []
  for (const handle of handles) {
    try {
      const permission = await handle.queryPermission({ mode: 'read' })
      if (permission !== 'granted') pendingHandles.push(handle)
    } catch {
      pendingHandles.push(handle)
    }
  }
  els.perm.hidden = pendingHandles.length === 0
}

async function grantPermission() {
  for (const handle of pendingHandles) {
    try {
      await handle.requestPermission({ mode: 'read' })
    } catch {
      // 다음 항목을 계속 묻습니다.
    }
  }
  await refreshPermission()
  if (state.currentId) await openEntry(state.currentId)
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
    }
    drag.indicator.className = 'drop-line'
    try { grip.setPointerCapture(event.pointerId) } catch { /* 캡처할 포인터가 없을 수 있습니다. */ }
  })

  els.list.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return
    const rows = [...els.list.querySelectorAll('.row')]
    let placed = false
    drag.indicator.remove()
    for (const row of rows) {
      const rect = row.getBoundingClientRect()
      if (event.clientY < rect.top + rect.height / 2) {
        row.before(drag.indicator)
        placed = true
        break
      }
    }
    if (!placed) els.list.append(drag.indicator)
  })

  async function finish(event) {
    if (!drag || event.pointerId !== drag.pointerId) return
    const { id, indicator } = drag
    drag = null
    const rows = [...els.list.querySelectorAll('.row')]
    let target = rows.length
    const next = indicator.nextElementSibling
    if (next?.classList.contains('row')) target = rows.indexOf(next)
    indicator.remove()
    const ids = activeIds().slice()
    const from = ids.indexOf(id)
    if (from < 0) return
    ids.splice(from, 1)
    let insertAt = target
    if (from < target) insertAt -= 1
    if (insertAt === from) return
    ids.splice(insertAt, 0, id)
    if (state.mode === 'favorites') state.favorites = ids
    else state.playlist = ids
    await saveLists()
    renderList()
  }

  els.list.addEventListener('pointerup', finish)
  els.list.addEventListener('pointercancel', finish)

  els.list.addEventListener('click', async (event) => {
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
    await openEntry(row.dataset.id)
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
  const handles = await itemsFromDataTransfer(event.dataTransfer)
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
  if (rerender && state.currentId) await openEntry(state.currentId)
}

function paintTheme() {
  const dark = document.documentElement.dataset.theme === 'dark'
  els.theme.setAttribute('aria-pressed', dark ? 'true' : 'false')
  els.theme.title = t('themeTitle')
  els.theme.setAttribute('aria-label', t(dark ? 'themeDark' : 'themeLight'))
}

function applyTheme(theme, rerender) {
  const next = theme === 'dark' ? 'dark' : 'light'
  document.documentElement.dataset.theme = next
  localStorage.setItem('mdreader.theme', next)
  setReaderTheme(next)
  paintTheme()
  if (rerender && state.currentId) openEntry(state.currentId)
}

function applyLanguage() {
  const code = getLang()
  document.documentElement.lang = code
  els.lang.textContent = code === 'ko' ? 'KO' : 'EN'
  els.lang.title = t('langTitle')
  els.lang.setAttribute('aria-label', t('langLabel'))
  paintTheme()
  els.railTitle.textContent = t('railTitle')
  els.copyDocs.textContent = t('copy')
  els.copyDocs.title = t('copyTitle')
  els.clear.textContent = t('clear')
  els.clearNote.textContent = t('clearNote')
  $('clear-yes').textContent = t('clear')
  $('clear-no').textContent = t('cancel')
  $('open-files').textContent = t('openFiles')
  $('open-folder').textContent = t('openFolder')
  els.fontKicker.textContent = t('font')
  els.tabPlaylist.parentElement.setAttribute('aria-label', t('listKind'))
  els.labelPlaylist.textContent = t('list')
  els.labelFavorites.textContent = t('favorites')
  els.permText.textContent = t('perm')
  $('perm-btn').textContent = t('permBtn')
  els.pagerPrev.textContent = t('prev')
  els.pagerNext.textContent = t('next')
  layoutApi.applyLayoutText()
  buildFontMenu()
  paintFontChoice(presetById(localStorage.getItem('mdreader.font') || 'pretendard'))
  renderList()
  if (!state.currentId) reader.clear()
}

setReaderTheme(document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light')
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

els.lang.addEventListener('click', () => {
  closeFontMenu()
  setLang(getLang() === 'en' ? 'ko' : 'en')
  applyLanguage()
})

els.theme.addEventListener('click', () => {
  closeFontMenu()
  applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark', true)
})

els.pagerPrev.addEventListener('click', () => step(-1))
els.pagerNext.addEventListener('click', () => step(1))
$('open-files').addEventListener('click', openFiles)
$('open-folder').addEventListener('click', openFolder)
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
  }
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
els.stage.addEventListener('scroll', () => {
  if (!state.currentId) return
  state.scroll[state.currentId] = els.stage.scrollTop
  clearTimeout(scrollTimer)
  scrollTimer = setTimeout(saveLists, 400)
}, { passive: true })

bindReorder()
reader.clear()
armWatch()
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

async function boot() {
  const [saved, entries, roots] = await Promise.all([
    store.getMeta('state'),
    store.getAllEntries(),
    store.getAllRoots(),
  ])
  for (const root of roots) state.roots.set(root.id, root)
  for (const entry of entries) state.entries.set(entry.id, entry)
  const known = (id) => state.entries.has(id)
  state.playlist = (saved?.playlist || []).filter(known)
  state.favorites = (saved?.favorites || []).filter(known)
  state.currentId = known(saved?.currentId) ? saved.currentId : null
  state.mode = saved?.mode === 'favorites' ? 'favorites' : 'playlist'
  state.scroll = saved?.scroll || {}
  state.seen = {}
  if (saved?.seen && typeof saved.seen === 'object') {
    for (const [id, paths] of Object.entries(saved.seen)) {
      if (!state.roots.has(id) || !Array.isArray(paths)) continue
      const list = paths.filter((path) => typeof path === 'string')
      if (list.length) state.seen[id] = list
    }
  }
  for (const root of state.roots.values()) watchRoot(root)
  setMode(state.mode)
  await refreshPermission()
  if (state.currentId && els.perm.hidden) await openEntry(state.currentId)
  else if (!state.currentId) reader.clear()
  const dangling = (saved?.playlist || []).length !== state.playlist.length
    || (saved?.favorites || []).length !== state.favorites.length
    || (saved?.currentId && saved.currentId !== state.currentId)
  if (dangling) await saveLists()
  refreshFolders()
}

boot().catch(() => {
  reader.fail(t('loadFail'))
})
