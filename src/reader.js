import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { blobForFile, isMarkdown, readRelativeFile, resolveRelative } from './files.js'

marked.use({ gfm: true, breaks: false })

let mermaidApi
let highlighter
let readerFont = 'Pretendard, "Pretendard Variable", sans-serif'

function mermaidConfig() {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    theme: 'neutral',
    fontFamily: readerFont,
  }
}

export function setReaderFont(family) {
  readerFont = family
  mermaidApi?.initialize(mermaidConfig())
}

async function highlightBlocks(root) {
  const blocks = [...root.querySelectorAll('pre code')]
  if (!blocks.length) return
  if (!highlighter) {
    const mod = await import('highlight.js/lib/common')
    highlighter = mod.default ?? mod
  }
  for (const block of blocks) highlighter.highlightElement(block)
}

async function drawMermaid(nodes, cancelled) {
  if (!nodes.length || cancelled()) return
  if (!mermaidApi) {
    const mod = await import('mermaid')
    mermaidApi = mod.default
    mermaidApi.initialize(mermaidConfig())
  }
  for (const node of nodes) {
    if (cancelled()) return
    const source = node.textContent || ''
    const id = `mmd-${crypto.randomUUID()}`
    try {
      const result = await mermaidApi.render(id, source)
      if (cancelled()) return
      node.innerHTML = result.svg
      result.bindFunctions?.(node)
      node.classList.add('mermaid-done')
    } catch (error) {
      document.getElementById(id)?.remove()
      document.getElementById(`d${id}`)?.remove()
      node.className = 'mermaid-error'
      node.replaceChildren()
      const summary = document.createElement('p')
      summary.textContent = '이 다이어그램을 그리지 못했습니다.'
      const pre = document.createElement('pre')
      pre.textContent = error?.message ? `${source}\n\n${error.message}` : source
      node.append(summary, pre)
    }
  }
}

function takeMermaid(root) {
  const nodes = []
  for (const code of [...root.querySelectorAll('pre code')]) {
    const lang = [...code.classList].find((name) => name.startsWith('language-'))?.slice('language-'.length)
    if (lang !== 'mermaid') continue
    const block = document.createElement('div')
    block.className = 'mermaid'
    block.textContent = code.textContent || ''
    code.parentElement.replaceWith(block)
    nodes.push(block)
  }
  return nodes
}

export function createReader(content, hooks) {
  let urls = []
  let job = 0

  function revoke() {
    for (const url of urls) URL.revokeObjectURL(url)
    urls = []
  }

  function cancelled(token) {
    return () => token !== job
  }

  content.addEventListener('click', (event) => {
    const link = event.target.closest('a')
    if (!link || !content.contains(link)) return
    const href = link.getAttribute('href') || ''
    if (!href || href.startsWith('#')) return
    if (/^https?:/i.test(href)) {
      link.target = '_blank'
      link.rel = 'noreferrer noopener'
      return
    }
    if (/^(mailto:|blob:|data:)/i.test(href)) return
    event.preventDefault()
    if (link.dataset.localMd) hooks.onMarkdownLink(link.dataset.localMd)
  })

  return {
    clear() {
      job += 1
      revoke()
      content.replaceChildren()
      const title = document.createElement('p')
      title.className = 'empty-msg'
      title.textContent = '문서를 열면 이곳에 표시됩니다.'
      const hint = document.createElement('p')
      hint.className = 'empty-hint'
      hint.textContent = '손잡이를 끌면 이동하고, 두 번 클릭하면 가운데와 기본 폭으로 돌아갑니다. 가장자리로 폭을 조절합니다.'
      content.append(title, hint)
    },
    fail(message) {
      job += 1
      revoke()
      content.replaceChildren()
      const title = document.createElement('p')
      title.className = 'empty-msg'
      title.textContent = message
      content.append(title)
    },
    async show(markdown, entry, isCancelled) {
      const token = ++job
      const stale = () => token !== job || isCancelled?.()
      revoke()
      if (!markdown.trim()) {
        content.replaceChildren()
        const title = document.createElement('p')
        title.className = 'empty-msg'
        title.textContent = '빈 문서입니다.'
        content.append(title)
        return
      }
      const html = DOMPurify.sanitize(marked.parse(markdown))
      if (stale()) return
      content.innerHTML = html
      for (const box of content.querySelectorAll('li > input[type="checkbox"]')) {
        box.classList.add('task-list-item-checkbox')
        box.disabled = true
        const item = box.parentElement
        item.classList.add('task-list-item')
        item.parentElement?.classList.add('contains-task-list')
      }
      const diagrams = takeMermaid(content)
      await highlightBlocks(content)
      if (stale()) return
      await drawMermaid(diagrams, cancelled(token))
      if (stale()) return
      await hydrate(content, entry, hooks.roots, urls)
      if (stale()) return
    },
  }
}

async function hydrate(content, entry, roots, urls) {
  const images = [...content.querySelectorAll('img[src]')]
  await Promise.all(images.map(async (image) => {
    const file = await readRelativeFile(entry, roots, image.getAttribute('src'))
    if (!file) return
    const url = URL.createObjectURL(blobForFile(file))
    urls.push(url)
    image.src = url
  }))

  const links = [...content.querySelectorAll('a[href]')]
  await Promise.all(links.map(async (link) => {
    const href = link.getAttribute('href')
    if (!href || /^(https?:|mailto:|#|blob:|data:)/i.test(href)) return
    const path = resolveRelative(entry.relativePath, href)
    if (!path || !entry.rootKey) return
    if (isMarkdown(path)) {
      link.dataset.localMd = path
      return
    }
    const file = await readRelativeFile(entry, roots, href)
    if (!file) return
    const url = URL.createObjectURL(blobForFile(file))
    urls.push(url)
    link.href = url
    link.target = '_blank'
    link.rel = 'noreferrer noopener'
  }))
}
