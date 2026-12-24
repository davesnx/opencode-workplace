type Failure = { ok: false; error: string }
export type Result<T> = { ok: true; value: T } | Failure

export function ok<T>(value: T): { ok: true; value: T } {
  return { ok: true, value }
}

export function fail(error: string): Failure {
  return { ok: false, error }
}

export function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export type Summary = {
  path: string
  title: string
  task: boolean
  special: boolean
  parent: string
  state: string
  done: boolean
  steps: { done: boolean }[]
  pullRequests: string[]
}
export type Document = Summary & { tasks: Summary[] }
export type Listing = { directory: string; documents: Document[]; special: string[]; warnings: string[] }
export type OpenDocument = Document & {
  directory: string
  body: string
  absolutePath: string
  warnings: string[]
  parentTitle?: string
}

export function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function array<T>(value: unknown, at: string, parse: (item: unknown, key: string) => Result<T>): Result<T[]> {
  if (!Array.isArray(value)) return fail(`${at}: expected an array`)
  const items: T[] = []
  for (const [index, item] of value.entries()) {
    const parsed = parse(item, `${at}[${index}]`)
    if (!parsed.ok) return parsed
    items.push(parsed.value)
  }
  return ok(items)
}

export function strings(value: unknown, at: string) {
  return array(value, at, (item, key) => typeof item === "string" ? ok(item) : fail(`${key}: expected a string`))
}

export function parseDirectory(value: unknown): Result<string> {
  if (value === undefined) return ok(".workplace")
  if (typeof value !== "string" || !value.split("/").every(part =>
    /^[a-z0-9_.-][a-z0-9_. -]*$/i.test(part) && !/[. ]$/.test(part) && part.toLowerCase() !== ".git")) {
    return fail("Workplace path must be a relative directory inside the main checkout.")
  }
  return ok(value)
}

const planPath = /^plans\/[^/]+_PLAN\.md$/i
const taskPath = /^tasks\/[^/]+\.md$/i
const notePath = /^[^./][^/]*\.md$/i

export function pullRequest(value: unknown, at: string): Result<string> {
  if (typeof value !== "string" || !/^https:\/\/github\.com\/[a-z0-9-]+\/(?!\.{1,2}\/)[a-z0-9_.-]+\/pull\/[1-9]\d*\/?$/i.test(value)) {
    return fail(`${at}: expected a GitHub pull request URL`)
  }
  return ok(value.replace(/\/$/, ""))
}

function summary(value: unknown, at: string, prefix: string): Result<Summary> {
  if (!object(value)) return fail(`${at}: expected an object`)
  const { path, title, task, special, parent, state, done } = value
  if (typeof path !== "string") return fail(`${at}.path: expected a string`)
  if (typeof title !== "string") return fail(`${at}.title: expected a string`)
  if (typeof state !== "string") return fail(`${at}.state: expected a string`)
  if (typeof parent !== "string") return fail(`${at}.parent: expected a string`)
  if (typeof done !== "boolean") return fail(`${at}.done: expected a boolean`)
  if (typeof task !== "boolean" || typeof special !== "boolean" || (task && special) ||
      !path.startsWith(prefix) || !(task ? taskPath : special ? notePath : planPath).test(path.slice(prefix.length))) {
    return fail(`${at}.path: inconsistent Workplace document kind`)
  }
  if (parent && (!task || !parent.startsWith(prefix) || !planPath.test(parent.slice(prefix.length)))) return fail(`${at}.parent: expected a plan path`)
  const steps = array(value.steps, `${at}.steps`, (step, key) =>
    object(step) && typeof step.done === "boolean" ? ok({ done: step.done }) : fail(`${key}.done: expected a boolean`))
  if (!steps.ok) return steps
  const links = array(value.pullRequests === undefined ? [] : value.pullRequests, `${at}.pullRequests`, pullRequest)
  if (!links.ok) return links
  if ((task || special) && links.value.length) return fail(`${at}: only plans can link pull requests`)
  return ok({ path, title, task, special, parent, state, done, steps: steps.value, pullRequests: links.value })
}

function document(value: Record<string, unknown>, at: string, prefix: string): Result<Document> {
  const doc = summary(value, at, prefix)
  if (!doc.ok) return doc
  const tasks = array(value.tasks, `${at}.tasks`, (item, key) => {
    const child = summary(item, key, prefix)
    if (!child.ok) return child
    if (!child.value.task || child.value.parent !== doc.value.path) {
      return fail(`${key}: expected a task belonging to ${doc.value.path}`)
    }
    return child
  })
  if (!tasks.ok) return tasks
  return ok({ ...doc.value, tasks: tasks.value })
}

export function parseList(value: unknown): Result<Listing> {
  if (!object(value)) return fail("list: expected an object")
  if (typeof value.error === "string") return fail(value.error)
  const directory = parseDirectory(value.directory)
  if (!directory.ok) return directory
  const prefix = `${directory.value}/`
  const documents = array(value.documents, "documents", (item, at) => {
    if (!object(item)) return fail(`${at}: expected an object`)
    const plan = document(item, at, prefix)
    if (!plan.ok) return plan
    if (plan.value.task || plan.value.special) return fail(`${at}.path: expected a Workplace plan`)
    return plan
  })
  if (!documents.ok) return documents
  const special = array(value.special, "special", (item, key) =>
    typeof item === "string" && item.startsWith(prefix) && notePath.test(item.slice(prefix.length)) ? ok(item) : fail(`${key}: expected a project note`))
  if (!special.ok) return special
  const warnings = strings(value.warnings, "warnings")
  if (!warnings.ok) return warnings
  return ok({ directory: directory.value, documents: documents.value, special: special.value, warnings: warnings.value })
}

export function parseOpen(value: unknown, path: string): Result<OpenDocument> {
  if (!object(value)) return fail("open: expected an object")
  if (typeof value.error === "string") return fail(value.error)
  const directory = parseDirectory(value.directory)
  if (!directory.ok) return directory
  const doc = document(value, "open", `${directory.value}/`)
  if (!doc.ok) return doc
  if (doc.value.path !== path) return fail(`open.path: expected ${path}`)
  const { body, absolutePath } = value
  if (typeof body !== "string") return fail("open.body: expected a string")
  if (typeof absolutePath !== "string") return fail("open.absolutePath: expected a string")
  const warnings = strings(value.warnings, "warnings")
  if (!warnings.ok) return warnings
  const opened: OpenDocument = { ...doc.value, directory: directory.value, body, absolutePath, warnings: warnings.value }
  if ("parentTitle" in value) {
    if (typeof value.parentTitle !== "string") return fail("open.parentTitle: expected a string")
    opened.parentTitle = value.parentTitle
  }
  return ok(opened)
}
