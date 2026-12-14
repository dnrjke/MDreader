export function listRuns(ids, rootIdOf) {
  const runs = []
  for (const id of ids) {
    const rootId = rootIdOf(id) || ''
    const last = runs[runs.length - 1]
    if (last && rootId && last.rootId === rootId) last.ids.push(id)
    else runs.push({ rootId, ids: [id] })
  }
  return runs
}
