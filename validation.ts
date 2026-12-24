function record(value: unknown, at: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${at}: expected an object`)
}

function text(value: unknown, at: string) {
  if (typeof value !== "string") throw new Error(`${at}: expected a string`)
  return value
}

function flag(value: unknown, at: string) {
  if (typeof value !== "boolean") throw new Error(`${at}: expected a boolean`)
  return value
}

function array<T>(value: unknown, at: string, decode: (item: unknown, path: string) => T): T[] {
  if (!Array.isArray(value)) throw new Error(`${at}: expected an array`)
  return value.map((item, i) => decode(item, `${at}[${i}]`))
}

function summary(value: unknown, at: string) {
  record(value, at)
  return {
    path: text(value.path, `${at}.path`),
    title: text(value.title, `${at}.title`),
    task: flag(value.task, `${at}.task`),
    special: flag(value.special, `${at}.special`),
    parent: text(value.parent, `${at}.parent`),
    state: text(value.state, `${at}.state`),
    done: flag(value.done, `${at}.done`),
    steps: array(value.steps, `${at}.steps`, (step, key) => {
      record(step, key)
      return { done: flag(step.done, `${key}.done`) }
    }),
  }
}

function document(value: unknown, at: string) {
  record(value, at)
  const doc = summary(value, at)
  return {
    ...doc,
    tasks: array(value.tasks, `${at}.tasks`, (item, key) => {
      const task = summary(item, key)
      if (!task.task || task.parent !== doc.path) throw new Error(`${key}: expected a task belonging to ${doc.path}`)
      return task
    }),
  }
}

export function decodeList(value: unknown) {
  record(value, "list")
  return {
    documents: array(value.documents, "documents", (item, at) => {
      const plan = document(item, at)
      if (plan.task || plan.special || !/^\.workplace\/plans\/[^/]+_PLAN\.md$/i.test(plan.path)) {
        throw new Error(`${at}.path: expected a Workplace plan`)
      }
      return plan
    }),
    special: array(value.special, "special", text),
    warnings: array(value.warnings, "warnings", text),
  }
}

export function decodeOpen(value: unknown, path: string) {
  record(value, "open")
  const doc = document(value, "open")
  if (doc.path !== path) throw new Error(`open.path: expected ${path}`)
  return {
    ...doc,
    body: text(value.body, "open.body"),
    absolutePath: text(value.absolutePath, "open.absolutePath"),
    warnings: array(value.warnings, "warnings", text),
    ...("parentTitle" in value ? { parentTitle: text(value.parentTitle, "open.parentTitle") } : {}),
  }
}
