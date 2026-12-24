import { readFile, readdir } from "node:fs/promises"
import { join } from "node:path"
import { decodeList, decodeOpen } from "./validation.ts"

export type Summary = Omit<ReturnType<typeof parse>, "body">
export type Document = Summary & { tasks: Summary[] }
export type OpenDocument = Awaited<ReturnType<typeof open>>

function parse(path: string, text: string) {
  const special = path.split("/").length === 2
  const steps: { done: boolean }[] = []
  let titleLine = -1
  let statusLine = -1
  let parentLine = -1
  let parent = ""
  let title = path.split("/").pop()!.replace(/(_PLAN)?\.md$/i, "").replace(/-/g, " ")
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
    const match = value.match(/^\s*(?:[-*+]|\d+[.)])\s+\[([ xX])\]\s+.+$/)
    if (match) steps.push({ done: match[1] !== " " })
    const field = value.match(/^(?:[-*+]\s+)?(?:status:|\*\*status:\*\*|\*\*status\*\*:)\s*(\S.*?)\s*$/i)
    if (!special && field && statusLine === -1) {
      statusLine = line
      state = field[1]
    }
    const plan = value.match(/^Plan:\s*\.\.\/plans\/([^/]+_PLAN\.md)\s*$/i)
    if (plan && path.startsWith(".workplace/tasks/") && parentLine === -1) {
      parentLine = line
      parent = `.workplace/plans/${plan[1]}`
    }
  }
  const task = path.startsWith(".workplace/tasks/")
  const done = /^(done|complete|completed|closed)$/i.test(state)
  const body = lines.filter((_, i) => i !== titleLine && i !== statusLine && i !== parentLine).join("\n").replace(/^(?:[ \t]*\n)+/, "")
  return { path, title, task, special, parent, state, done, steps, body }
}

async function entries(directory: string) {
  try {
    return await readdir(directory, { withFileTypes: true })
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return []
    throw error
  }
}

async function paths(root: string) {
  const base = join(root, ".workplace")
  if (!(await entries(root)).some(entry => entry.name === ".workplace" && entry.isDirectory())) return []
  const files: string[] = []
  for (const folder of await entries(base)) {
    if (folder.isFile() && /^[^.].*\.md$/i.test(folder.name)) files.push(`.workplace/${folder.name}`)
    if (!folder.isDirectory() || !["tasks", "plans"].includes(folder.name)) continue
    const pattern = folder.name === "plans" ? /_PLAN\.md$/i : /\.md$/i
    for (const file of await entries(join(base, folder.name))) {
      if (file.isFile() && pattern.test(file.name)) files.push(`.workplace/${folder.name}/${file.name}`)
    }
  }
  return files.sort()
}

async function read(root: string, path: string) {
  const bytes = await readFile(join(root, path))
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  return parse(path, text)
}

async function summaries(root: string, files: string[], warnings: string[]) {
  const result: Summary[] = []
  for (const path of files) {
    try {
      const { body, ...doc } = await read(root, path)
      result.push(doc)
    } catch (error) {
      if (!(error instanceof Error && "code" in error && typeof error.code === "string")) throw error
      const reason = error.code === "ERR_ENCODING_INVALID_ENCODED_DATA" ? "Invalid UTF-8" : error.code
      warnings.push(`${path}: ${reason}`)
    }
  }
  return result
}

async function linkedTasks(root: string, files: string[], plans: Set<string>, warnings: string[]) {
  const tasks = await summaries(root, files.filter(path => path.startsWith(".workplace/tasks/")), warnings)
  const byPlan = new Map<string, Summary[]>()
  for (const task of tasks) {
    if (!plans.has(task.parent)) {
      warnings.push(`${task.path}: ${task.parent ? `Plan unavailable: ${task.parent}` : "Missing or invalid Plan: field"}`)
      continue
    }
    const group = byPlan.get(task.parent) ?? []
    group.push(task)
    byPlan.set(task.parent, group)
  }
  return byPlan
}

export async function list(root: string) {
  const files = await paths(root)
  const special = files.filter(path => path.split("/").length === 2)
  const warnings: string[] = []
  const plans = await summaries(root, files.filter(path => path.startsWith(".workplace/plans/")), warnings)
  const tasks = await linkedTasks(root, files, new Set(plans.map(plan => plan.path)), warnings)
  const documents = plans
    .map(plan => ({ ...plan, tasks: tasks.get(plan.path) ?? [] }))
    .sort((a, b) => Number(a.done) - Number(b.done))
  return decodeList({ documents, special, warnings })
}

export async function open(root: string, path: string) {
  const files = await paths(root)
  if (!files.includes(path)) throw new Error("Document unavailable. Refresh Workplace.")
  const doc = await read(root, path)
  const warnings: string[] = []
  let parentTitle: string | undefined
  let tasks: Summary[] = []
  if (doc.task) {
    if (files.includes(doc.parent)) parentTitle = (await summaries(root, [doc.parent], warnings))[0]?.title
    else warnings.push(doc.parent ? `Plan unavailable: ${doc.parent}` : "Missing or invalid Plan: field")
  } else if (!doc.special) {
    const groups = await linkedTasks(root, files, new Set(files), warnings)
    tasks = groups.get(path) ?? []
  }
  return decodeOpen({ ...doc, tasks, ...(parentTitle ? { parentTitle } : {}), warnings, absolutePath: join(root, path) }, path)
}
