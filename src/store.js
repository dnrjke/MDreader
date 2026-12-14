import { t } from './i18n.js'

const DB_NAME = 'mdreader'
const DB_VERSION = 2

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION)
    req.onupgradeneeded = (event) => {
      const db = req.result
      if (!db.objectStoreNames.contains('entries')) db.createObjectStore('entries', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('roots')) db.createObjectStore('roots', { keyPath: 'id' })
      if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta')
      if (event.oldVersion > 0 && event.oldVersion < 2) migrateSingleList(req.transaction)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

function migrateSingleList(tx) {
  const meta = tx.objectStore('meta')
  const reading = meta.get('state')
  reading.onsuccess = () => {
    const saved = reading.result
    if (saved && Array.isArray(saved.tabs)) return
    const tabId = crypto.randomUUID()
    const playlist = Array.isArray(saved?.playlist) ? saved.playlist.filter((id) => typeof id === 'string') : []
    const currentId = typeof saved?.currentId === 'string' ? saved.currentId : null
    meta.put({
      activeTabId: tabId,
      favorites: Array.isArray(saved?.favorites) ? saved.favorites.filter((id) => typeof id === 'string') : [],
      tabs: [{
        id: tabId,
        name: '',
        nameLocked: false,
        playlist,
        selectedId: currentId,
        currentId,
        mode: saved?.mode === 'favorites' ? 'favorites' : 'playlist',
        scroll: saved?.scroll && typeof saved.scroll === 'object' ? saved.scroll : {},
        favoriteScroll: {},
        seen: saved?.seen && typeof saved.seen === 'object' ? saved.seen : {},
      }],
    }, 'state')
  }
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error)
    tx.onabort = () => reject(tx.error || new Error(t('saveAbort')))
  })
}

export function createStore() {
  let dbp
  const db = () => (dbp ??= openDb())

  async function getMeta(key) {
    const database = await db()
    return new Promise((resolve, reject) => {
      const tx = database.transaction('meta', 'readonly')
      const req = tx.objectStore('meta').get(key)
      req.onsuccess = () => resolve(req.result)
      req.onerror = () => reject(req.error)
    })
  }

  async function setMeta(key, value) {
    const database = await db()
    const tx = database.transaction('meta', 'readwrite')
    tx.objectStore('meta').put(value, key)
    await txDone(tx)
  }

  function persistable(entry) {
    return Boolean(entry && (entry.rootKey || entry.fileHandle) && !entry.ephemeralFile)
  }

  async function putEntries(entries) {
    const list = entries.filter(persistable)
    if (!list.length) return
    const database = await db()
    const tx = database.transaction('entries', 'readwrite')
    const store = tx.objectStore('entries')
    for (const entry of list) {
      const stored = { ...entry }
      delete stored.ephemeralFile
      store.put(stored)
    }
    await txDone(tx)
  }

  async function deleteEntries(ids) {
    if (!ids.length) return
    const database = await db()
    const tx = database.transaction('entries', 'readwrite')
    const store = tx.objectStore('entries')
    for (const id of ids) store.delete(id)
    await txDone(tx)
  }

  async function getAllEntries() {
    const database = await db()
    return new Promise((resolve, reject) => {
      const tx = database.transaction('entries', 'readonly')
      const req = tx.objectStore('entries').getAll()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror = () => reject(req.error)
    })
  }

  async function putRoot(root) {
    const database = await db()
    const tx = database.transaction('roots', 'readwrite')
    tx.objectStore('roots').put(root)
    await txDone(tx)
  }

  async function getAllRoots() {
    const database = await db()
    return new Promise((resolve, reject) => {
      const tx = database.transaction('roots', 'readonly')
      const req = tx.objectStore('roots').getAll()
      req.onsuccess = () => resolve(req.result || [])
      req.onerror = () => reject(req.error)
    })
  }

  async function loadLibrary() {
    const database = await db()
    return new Promise((resolve, reject) => {
      const tx = database.transaction(['meta', 'entries', 'roots'], 'readonly')
      const saved = tx.objectStore('meta').get('state')
      const entries = tx.objectStore('entries').getAll()
      const roots = tx.objectStore('roots').getAll()
      const out = { saved: null, entries: [], roots: [] }
      saved.onsuccess = () => { out.saved = saved.result }
      entries.onsuccess = () => { out.entries = entries.result || [] }
      roots.onsuccess = () => { out.roots = roots.result || [] }
      tx.oncomplete = () => resolve(out)
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error || new Error(t('saveAbort')))
    })
  }

  async function deleteRoots(ids) {
    if (!ids.length) return
    const database = await db()
    const tx = database.transaction('roots', 'readwrite')
    const store = tx.objectStore('roots')
    for (const id of ids) store.delete(id)
    await txDone(tx)
  }

  return { getMeta, setMeta, putEntries, deleteEntries, getAllEntries, putRoot, getAllRoots, deleteRoots, loadLibrary }
}
