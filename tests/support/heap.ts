// Reads a V8 heap snapshot the way the garbage collector sees it.
interface Snapshot {
  snapshot: {
    meta: {
      node_fields: string[]
      node_types: [string[], ...unknown[]]
      edge_fields: string[]
      edge_types: [string[], ...unknown[]]
    }
  }
  nodes: number[]
  edges: number[]
  strings: string[]
}

/**
 * Text that the page itself still holds on to, with the way it is held. What
 * only the test keeps alive, through its debugger handles, does not count.
 */
export function heldText(json: string): Map<string, string> {
  const { snapshot, nodes, edges, strings } = JSON.parse(json) as Snapshot
  const { node_fields, node_types, edge_fields, edge_types } = snapshot.meta
  const [nodeSize, edgeSize] = [node_fields.length, edge_fields.length]
  const node = (at: number, field: string) =>
    nodes[at * nodeSize + node_fields.indexOf(field)] as number
  const edge = (at: number, field: string) =>
    edges[at * edgeSize + edge_fields.indexOf(field)] as number
  const count = nodes.length / nodeSize
  const first = new Uint32Array(count + 1)
  for (let at = 0; at < count; at++) first[at + 1] = (first[at] as number) + node(at, 'edge_count')

  const nameOf = (at: number) => strings[node(at, 'name')] ?? ''
  const edgeName = (at: number) => {
    const type = edge_types[0][edge(at, 'type')]
    const value = edge(at, 'name_or_index')
    return type === 'element' || type === 'hidden' ? `[${value}]` : (strings[value] ?? '')
  }
  const parent = new Int32Array(count).fill(-1)
  const queue = [0]
  parent[0] = 0
  for (let next = 0; next < queue.length; next++) {
    const from = queue[next] as number
    for (let at = first[from] as number; at < (first[from + 1] as number); at++) {
      const name = edgeName(at)
      if (edge_types[0][edge(at, 'type')] === 'weak') continue
      if (/DevTools console|__playwright/.test(name)) continue
      const to = edge(at, 'to_node') / nodeSize
      if (parent[to] !== -1) continue
      parent[to] = from
      queue.push(to)
    }
  }

  const held = new Map<string, string>()
  for (const at of queue) {
    const type = node_types[0][node(at, 'type')] ?? ''
    if (!/string|native|code/.test(type)) continue
    const path: string[] = []
    for (let step = parent[at] as number; step > 0; step = parent[step] as number) {
      path.unshift(nameOf(step).slice(0, 60))
    }
    held.set(nameOf(at), path.slice(process.env.OBSCURA_PATHS ? -40 : -8).join(' > '))
  }
  return held
}
