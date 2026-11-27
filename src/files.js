import { t } from './i18n.js'

const MARKDOWN = /\.(md|markdown)$/i

const MIME = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  avif: 'image/avif',
  bmp: 'image/bmp',
}

export function isMarkdown(name) {
  return MARKDOWN.test(name || '')
}

export function resolveRelative(fromPath, url) {
  if (!url || /^(https?:|data:|blob:|mailto:|#)/i.test(url)) return null
  let raw = url.split('#')[0].split('?')[0]
  try {
    raw = decodeURIComponent(raw)
  } catch {
    return null
  }
  if (!raw || raw.startsWith('/')) return null
  const parts = String(fromPath || '').split('/').slice(0, -1).filter(Boolean)
  for (const seg of raw.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (!parts.length) return null
      parts.pop()
    } else {
      parts.push(seg)
    }
  }
  return parts.join('/')
}

async function getFileFromRoot(rootHandle, relativePath) {
  const parts = String(relativePath || '').split('/').filter(Boolean)
  if (!parts.length) throw new Error(t('noPath'))
  let dir = rootHandle
  for (const seg of parts.slice(0, -1)) {
    dir = await dir.getDirectoryHandle(seg)
  }
  return dir.getFileHandle(parts.at(-1))
}

export async function fileHandleOf(entry, roots) {
  if (entry.rootKey) {
    const root = roots.get(entry.rootKey)
    if (!root) throw new Error(t('noRoot'))
    return getFileFromRoot(root.handle, entry.relativePath)
  }
  if (entry.fileHandle) return entry.fileHandle
  return null
}

export async function readEntryFile(entry, roots) {
  if (entry.ephemeralFile) return entry.ephemeralFile
  const handle = await fileHandleOf(entry, roots)
  if (!handle) throw new Error(t('noFile'))
  return handle.getFile()
}

export async function readEntryText(entry, roots) {
  const file = await readEntryFile(entry, roots)
  return file.text()
}

export async function readRelativeFile(entry, roots, url) {
  if (!entry?.rootKey) return null
  const path = resolveRelative(entry.relativePath, url)
  if (!path) return null
  const root = roots.get(entry.rootKey)
  if (!root) return null
  try {
    const handle = await getFileFromRoot(root.handle, path)
    return handle.getFile()
  } catch {
    return null
  }
}

export function blobForFile(file) {
  const ext = file.name.split('.').pop()?.toLowerCase()
  const guessed = MIME[ext]
  if (!guessed || file.type === guessed) return file
  return file.slice(0, file.size, guessed)
}

export function sameFileFast(a, b) {
  if (!a || !b) return false
  if (a.id && a.id === b.id) return true
  if (a.rootKey && b.rootKey) {
    if (a.rootKey !== b.rootKey) return null
    return a.relativePath === b.relativePath
  }
  if (a.ephemeralFile && b.ephemeralFile) {
    const fa = a.ephemeralFile
    const fb = b.ephemeralFile
    return fa.name === fb.name && fa.size === fb.size && fa.lastModified === fb.lastModified
  }
  return null
}

export async function sameFile(a, b, roots) {
  const fast = sameFileFast(a, b)
  if (fast !== null) return fast
  try {
    const ha = await fileHandleOf(a, roots)
    const hb = await fileHandleOf(b, roots)
    if (!ha || !hb) return false
    return ha.isSameEntry(hb)
  } catch {
    return false
  }
}

export async function collectMarkdown(dirHandle) {
  const found = []
  async function walk(dir, prefix) {
    for await (const [name, handle] of dir.entries()) {
      if (name.startsWith('.')) continue
      if (handle.kind === 'directory') {
        if (name === 'node_modules') continue
        await walk(handle, `${prefix}${name}/`)
      } else if (isMarkdown(name)) {
        found.push({ name, relativePath: `${prefix}${name}` })
      }
    }
  }
  await walk(dirHandle, '')
  found.sort((a, b) => a.relativePath.localeCompare(b.relativePath, 'ko'))
  return found
}

export async function itemsFromDataTransfer(dataTransfer) {
  const items = [...dataTransfer.items].filter((item) => item.kind === 'file')
  return Promise.all(items.map(async (item) => {
    if (typeof item.getAsFileSystemHandle === 'function') {
      try {
        const handle = await item.getAsFileSystemHandle()
        if (handle) return handle
      } catch {
        // File 객체로 이어 갑니다.
      }
    }
    return item.getAsFile()
  }))
}
