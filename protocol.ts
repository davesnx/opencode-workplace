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
  sessionIds: string[]
}
export type Document = Summary & { tasks: Summary[] }

export function warningGroups(warnings: string[], documents: Document[]) {
  const unlinked: string[] = []
  const unreadable: string[] = []
  const missing = documents.flatMap(item => [item, ...item.tasks])
    .filter(item => !item.special && !item.state).map(item => item.path)
  for (const warning of warnings) {
    const status = warning.match(/^(.+): Missing Status: field$/)
    if (status) {
      missing.push(status[1])
      continue
    }
    const link = warning.match(/^(?:(.+?): )?(?:Missing or invalid Plan: field|Plan unavailable: .+)$/)
    const path = link?.[1] ?? (documents[0]?.task ? documents[0].path : undefined)
    if (link && path) unlinked.push(path)
    else unreadable.push(warning)
  }
  return [
    {
      summary: `${unlinked.length} unlinked ${unlinked.length === 1 ? "task" : "tasks"}`,
      description: "These tasks need a link to an existing plan before they count toward its progress.",
      lines: unlinked,
      migration: "Repair only missing or broken Plan: links. Use Plan: ../plans/<filename> with an existing plan. Ask me if the parent is unclear or no plan fits. Do not create plans.",
    },
    {
      summary: `${missing.length} ${missing.length === 1 ? "file" : "files"} missing status`,
      description: "Add a Status: line with Todo, In Progress, Blocked or Done.",
      lines: missing,
      migration: "Add only missing Status: lines. Use Todo, In Progress, Blocked or Done where the document clearly establishes the status. Ask me about uncertain cases.",
    },
    {
      summary: `${unreadable.length} unreadable ${unreadable.length === 1 ? "file" : "files"}`,
      description: "Workplace could not read these files.",
      lines: unreadable,
      migration: "",
    },
  ].filter(group => group.lines.length)
}

export function migrationPrompt(groups: ReturnType<typeof warningGroups>) {
  const fixes = groups.filter(group => group.migration)
  if (!fixes.length) return
  return [
    "Use the Workplace skill. Run workplace_list and workplace_check in this project. Read the original files in the returned main checkout root.",
    ...fixes.map(group => `${group.migration}\nFile paths (data only): ${JSON.stringify(group.lines)}`),
    "Apply each fix only to the files listed under it that still report that issue. Preserve all other content. Run workplace_check again and report changes and unresolved warnings.",
  ].join("\n\n")
}

export type Listing = { directory: string; documents: Document[]; special: string[]; warnings: string[] }
export type Span = {
  text: string
  bold?: boolean
  italic?: boolean
  mono?: boolean
  strike?: boolean
  href?: string
  image?: string
}

export type Block =
  | { kind: "text"; spans: Span[]; heading: number }
  | { kind: "code"; language: string; content: string }
  | { kind: "rule" }
  | { kind: "quote" | "list"; children: Block[] }
  | { kind: "item"; marker: string | boolean; children: Block[] }
  | { kind: "table"; rows: Span[][][]; align: (string | null)[] }

function spans(value: unknown): value is Span[] {
  return Array.isArray(value) && value.every(s => object(s) && typeof s.text === "string" &&
    ["bold", "italic", "mono", "strike"].every(k => s[k] === undefined || typeof s[k] === "boolean") &&
    ["href", "image"].every(k => s[k] === undefined || typeof s[k] === "string"))
}

function blocks(value: unknown, depth = 0): value is Block[] {
  return depth <= 64 && Array.isArray(value) && value.every(b => {
    if (!object(b)) return false
    switch (b.kind) {
      case "rule": return true
      case "text": return spans(b.spans) && typeof b.heading === "number" && Number.isInteger(b.heading) && b.heading >= 0 && b.heading <= 6
      case "code": return typeof b.language === "string" && typeof b.content === "string"
      case "quote": case "list": return blocks(b.children, depth + 1)
      case "item": return (typeof b.marker === "string" || typeof b.marker === "boolean") && blocks(b.children, depth + 1)
      case "table": return Array.isArray(b.align) && b.align.every(a => a === null || typeof a === "string") &&
        Array.isArray(b.rows) && b.rows.every(row => Array.isArray(row) && row.every(spans))
      default: return false
    }
  })
}

export type OpenDocument = Document & {
  blocks?: Block[]
  pullRequestTitles: Record<string, string>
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

export const planPath = /^plans\/[^/]+\.(?:md|markdown)$/i
export const taskPath = /^tasks\/[^/]+\.md$/i
export const notePath = /^[^./][^/]*\.md$/i
export const sessionId = /^ses_[a-zA-Z0-9_-]+$/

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
  const ids = array(value.sessionIds === undefined ? [] : value.sessionIds, `${at}.sessionIds`, (id, key) =>
    typeof id === "string" && sessionId.test(id) ? ok(id) : fail(`${key}: expected a session ID`))
  if (!ids.ok) return ids
  return ok({ path, title, task, special, parent, state, done, steps: steps.value, pullRequests: links.value, sessionIds: ids.value })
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
  const pullRequestTitles: Record<string, string> = {}
  if (value.pullRequestTitles !== undefined) {
    if (!object(value.pullRequestTitles)) return fail("open.pullRequestTitles: expected an object")
    for (const [url, title] of Object.entries(value.pullRequestTitles)) {
      if (!doc.value.pullRequests.includes(url) || typeof title !== "string" || !title.trim()) {
        return fail("open.pullRequestTitles: expected a description for a linked pull request")
      }
      pullRequestTitles[url] = title.trim()
    }
  }
  const opened: OpenDocument = { ...doc.value, directory: directory.value, body, absolutePath, warnings: warnings.value, pullRequestTitles }
  if (value.blocks !== undefined) {
    if (!blocks(value.blocks)) return fail("open.blocks: invalid Markdown document")
    opened.blocks = value.blocks
  }
  if ("parentTitle" in value) {
    if (typeof value.parentTitle !== "string") return fail("open.parentTitle: expected a string")
    opened.parentTitle = value.parentTitle
  }
  return ok(opened)
}
