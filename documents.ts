import { readFile, readdir } from "node:fs/promises"
import { join, posix } from "node:path"
import type { Dirent } from "node:fs"
import { fail, message, notePath, ok, planPath, pullRequest, sessionId, taskPath, type Listing, type OpenDocument, type Result, type Summary } from "./protocol.ts"

function parse(path: string, text: string, directory: string) {
  const special = posix.dirname(path) === directory
  const task = posix.dirname(path) === `${directory}/tasks`
  const steps: { done: boolean }[] = []
  const pullRequests = new Set<string>()
  const sessionIds = new Set<string>()
  const pullRequestTitles: Record<string, string> = {}
  const linkLines = new Set<number>()
  let titleLine = -1
  let statusLine = -1
  let parentLine = -1
  let parent = ""
  let title = path.slice(path.lastIndexOf("/") + 1).replace(/(_PLAN)?\.(md|markdown)$/i, "").replace(/-/g, " ")
  let state = ""
  let fence = ""
  const lines = text.split(/\r?\n/)
  for (const [line, value] of lines.entries()) {
    const marker = value.match(/^\s*(`{3,}|~{3,})/)?.[1]
    if (fence) {
      if (marker?.startsWith(fence) && value.trim() === marker) fence = ""
      continue
    }
    if (marker) {
      fence = marker
      continue
    }
    if (titleLine === -1 && /^\uFEFF?#\s+\S/.test(value)) {
      titleLine = line
      title = value.replace(/^\uFEFF?#\s+/, "").replace(/\s+#+\s*$/, "").trim()
    }
    if (value.startsWith("sessionId:")) {
      const id = value.slice("sessionId:".length).trim()
      if (sessionId.test(id)) {
        sessionIds.add(id)
        linkLines.add(line)
      }
    }
    if (!special && !task && /^PR:/i.test(value)) {
      const field = value.slice(3).trim()
      const labeled = field.match(/^\[(.+)\]\((https:\/\/[^()\s]+)\)$/i)
      const link = pullRequest(labeled?.[2] ?? field, path)
      if (link.ok) {
        pullRequests.add(link.value)
        if (labeled?.[1].trim()) pullRequestTitles[link.value] = labeled[1].trim()
        linkLines.add(line)
      }
    }
    const match = value.match(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+.+$/)
    if (match) steps.push({ done: match[1] !== " " })
    const field = value.match(/^(?:[-*+]\s+)?(?:status:|\*\*status:\*\*|\*\*status\*\*:)\s*(\S.*?)\s*$/i)
    if (!special && field && statusLine === -1) {
      statusLine = line
      state = field[1]
    }
    const plan = value.match(/^Plan:\s*\.\.\/plans\/(.+?)\s*$/i)
    if (plan && task && parentLine === -1 && planPath.test(`plans/${plan[1]}`)) {
      parentLine = line
      parent = `${directory}/plans/${plan[1]}`
    }
  }
  if (!special && !task && (!state || /^unset$/i.test(state))) state = "Todo"
  const done = /^(done|complete|completed|closed)$/i.test(state)
  const body = lines.filter((_, i) => i !== titleLine && i !== statusLine && i !== parentLine && !linkLines.has(i)).join("\n").replace(/^(?:[ \t]*\n)+/, "")
  return { path, title, task, special, parent, state, done, steps, body, sessionIds: [...sessionIds], pullRequests: [...pullRequests], pullRequestTitles }
}

async function entries(directory: string): Promise<Result<Dirent[]>> {
  try {
    return ok(await readdir(directory, { withFileTypes: true }))
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return ok([])
    return fail(message(error))
  }
}

async function paths(root: string, directory: string): Promise<Result<string[]>> {
  let base = root
  for (const part of directory.split("/")) {
    const top = await entries(base)
    if (!top.ok) return top
    const entry = top.value.find(item => item.name === part)
    if (!entry) return ok([])
    if (!entry.isDirectory()) return fail(`Expected a directory: ${join(base, part)}`)
    base = join(base, part)
  }
  const folders = await entries(base)
  if (!folders.ok) return folders
  const files: string[] = []
  for (const folder of folders.value) {
    if (folder.isFile() && notePath.test(folder.name)) files.push(`${directory}/${folder.name}`)
    if (!folder.isDirectory() || !["tasks", "plans"].includes(folder.name)) continue
    const children = await entries(join(base, folder.name))
    if (!children.ok) return children
    for (const file of children.value) {
      if (!file.isFile()) continue
      const path = `${folder.name}/${file.name}`
      if (planPath.test(path) || taskPath.test(path)) files.push(`${directory}/${path}`)
    }
  }
  return ok(files.sort())
}

async function read(root: string, path: string, directory: string) {
  let text: string
  try {
    const bytes = await readFile(join(root, path))
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    const reason = code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? "Invalid UTF-8" : code ?? message(error)
    return fail(`${path}: ${reason}`)
  }
  return ok(parse(path, text, directory))
}

async function summaries(root: string, files: string[], warnings: string[], directory: string) {
  const result: Summary[] = []
  for (const path of files) {
    const parsed = await read(root, path, directory)
    if (!parsed.ok) {
      warnings.push(parsed.error)
      continue
    }
    const { body, pullRequestTitles, ...doc } = parsed.value
    result.push(doc)
  }
  return result
}

async function linkedTasks(root: string, files: string[], plans: Set<string>, warnings: string[], directory: string) {
  const tasks = await summaries(root, files.filter(path => path.startsWith(`${directory}/tasks/`)), warnings, directory)
  const byPlan = new Map<string, Summary[]>()
  for (const task of tasks) {
    if (!plans.has(task.parent)) {
      warnings.push(`${task.path}: ${task.parent ? `Plan unavailable: ${task.parent}` : "Missing or invalid Plan: field"}`)
      if (!task.state) warnings.push(`${task.path}: Missing Status: field`)
      continue
    }
    const group = byPlan.get(task.parent) ?? []
    group.push(task)
    byPlan.set(task.parent, group)
  }
  return byPlan
}

export async function list(root: string, directory = ".workplace"): Promise<Result<Listing>> {
  const found = await paths(root, directory)
  if (!found.ok) return found
  const files = found.value
  const special = files.filter(path => posix.dirname(path) === directory)
  const warnings: string[] = []
  const plans = await summaries(root, files.filter(path => path.startsWith(`${directory}/plans/`)), warnings, directory)
  const tasks = await linkedTasks(root, files, new Set(plans.map(plan => plan.path)), warnings, directory)
  const documents = plans
    .map(plan => ({ ...plan, tasks: tasks.get(plan.path) ?? [] }))
    .sort((a, b) => Number(a.done) - Number(b.done))
  return ok({ directory, documents, special, warnings })
}

export async function check(root: string, directory: string) {
  const listing = await list(root, directory)
  if (!listing.ok) return listing
  const { warnings, special, documents } = listing.value
  for (const plan of documents) {
    for (const item of [plan, ...plan.tasks]) {
      if (!item.state) warnings.push(`${item.path}: Missing Status: field`)
    }
  }
  for (const path of special) {
    const note = await read(root, path, directory)
    if (!note.ok) warnings.push(note.error)
  }
  return ok({ warnings })
}

export async function open(root: string, path: string, directory = ".workplace"): Promise<Result<OpenDocument>> {
  const found = await paths(root, directory)
  if (!found.ok) return found
  const files = found.value
  if (!files.includes(path)) return fail("Document unavailable. Refresh Workplace.")
  const parsed = await read(root, path, directory)
  if (!parsed.ok) return parsed
  const doc = parsed.value
  const warnings: string[] = []
  let parentTitle: string | undefined
  let tasks: Summary[] = []
  if (doc.task) {
    if (files.includes(doc.parent)) parentTitle = (await summaries(root, [doc.parent], warnings, directory))[0]?.title
    else warnings.push(doc.parent ? `Plan unavailable: ${doc.parent}` : "Missing or invalid Plan: field")
  } else if (!doc.special) {
    const groups = await linkedTasks(root, files, new Set(files), warnings, directory)
    tasks = groups.get(path) ?? []
  }
  return ok({ ...doc, directory, tasks, ...(parentTitle ? { parentTitle } : {}), warnings, absolutePath: join(root, path) })
}
