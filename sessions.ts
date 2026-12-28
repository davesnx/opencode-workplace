import { object, ok, fail, type Result } from "./protocol.ts"

type Session = { id: string; directory: string; updated: number }
type Page = { data: unknown[]; next?: string }
type Get = (path: string) => Promise<unknown>

async function page(get: Get, path: string, cursor?: string): Promise<Result<Page>> {
  const result = await get(path + (cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""))
  if (!object(result) || !Array.isArray(result.data) || !object(result.cursor)) return fail("Invalid history page")
  const next = result.cursor.next
  if (next != null && (typeof next !== "string" || next === cursor)) return fail("Invalid history cursor")
  return ok({ data: result.data, next: next || undefined })
}

function activity(part: unknown, files: Set<string>, directory: string, root: string) {
  if (!object(part) || part.type !== "tool" || !object(part.state) || part.state.status !== "completed") return
  const { input, metadata } = part.state
  if (!object(input)) return
  const matches = (path: unknown) => {
    if (typeof path !== "string") return false
    const base = part.name === "workplace_open" ? root : directory
    const parts: string[] = []
    for (const segment of (path.startsWith("/") ? path : `${base}/${path}`).split("/")) {
      if (segment === "..") parts.pop()
      else if (segment && segment !== ".") parts.push(segment)
    }
    return files.has("/" + parts.join("/"))
  }
  if (part.name === "patch" || part.name === "apply_patch") {
    if (object(metadata) && Array.isArray(metadata.files) &&
      metadata.files.some(file => object(file) && (matches(file.file) || matches(file.filePath)))) return "Edited"
    return
  }
  if (!matches(input.path ?? input.filePath)) return
  if (part.name === "workplace_open" || part.name === "read") return "Read"
  if (part.name === "write" || part.name === "edit") return "Edited"
}

export function planHistory() {
  const cache = new Map<string, { updated: number; action?: string }>()
  return async (get: Get, doc: { path: string; absolutePath: string; tasks: { path: string }[] },
    active: () => boolean, cursor?: string) => {
    const location = await get("/api/location")
    if (!object(location) || typeof location.directory !== "string") return fail("Location unavailable")
    const currentDirectory = location.directory
    const project = object(location.project) ? location.project.id : undefined
    const scope = typeof project === "string" && project !== "global"
      ? `project=${encodeURIComponent(project)}` : `directory=${encodeURIComponent(location.directory)}`
    const limit = 12
    const sessions = await page(get, `/api/session?${scope}&limit=${limit}`, cursor)
    if (!sessions.ok) return sessions
    const paths = [doc.path, ...doc.tasks.map(task => task.path)]
    const root = doc.absolutePath.slice(0, -doc.path.length)
    const files = new Set(paths.map(path => root + path))
    const items: { id: string; title: string; detail: string }[] = []
    let skipped = 0
    async function find(session: Session) {
      const key = JSON.stringify([session.id, session.directory, root, paths])
      const cached = cache.get(key)
      if (cached?.updated === session.updated) return cached.action
      let directory = session.directory
      let sameProject = true
      let next: string | undefined
      do {
        if (!active()) return
        const messages = await page(get, `/api/session/${encodeURIComponent(session.id)}/message?limit=25`, next)
        if (!messages.ok) { skipped++; return }
        for (const message of messages.value.data) {
          if (!object(message)) continue
          if (message.type === "location-switched") {
            const previous = message.previous
            if (!object(previous) || !object(previous.location) || typeof previous.location.directory !== "string") {
              sameProject = false
              continue
            }
            directory = previous.location.directory
            sameProject = project && project !== "global" ? previous.projectID === project : directory === currentDirectory
            continue
          }
          if (!sameProject || message.type !== "assistant" || !Array.isArray(message.content)) continue
          for (let i = message.content.length - 1; i >= 0; i--) {
            const action = activity(message.content[i], files, directory, root)
            if (!action) continue
            cache.set(key, { updated: session.updated, action })
            return action
          }
        }
        next = messages.value.next
      } while (next)
      cache.set(key, { updated: session.updated })
    }
    for (const session of sessions.value.data) {
      if (!active()) return fail("Cancelled")
      if (!object(session) || typeof session.id !== "string" || typeof session.title !== "string" ||
        !object(session.location) || typeof session.location.directory !== "string" ||
        !object(session.time) || typeof session.time.updated !== "number") { skipped++; continue }
      const { id, title } = session
      const detail = await find({ id, directory: session.location.directory, updated: session.time.updated })
      if (detail) items.push({ id, title, detail })
    }
    return ok({ items, next: sessions.value.data.length === limit ? sessions.value.next : undefined, skipped })
  }
}
