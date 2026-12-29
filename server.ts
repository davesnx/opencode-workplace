import { Plugin, Skill } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { lexer, type Token, type Tokens } from "marked"
import type { Block, Span } from "./protocol.ts"
import { execFile } from "node:child_process"
import { lstatSync, watch, type FSWatcher } from "node:fs"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { check, list, open } from "./documents.ts"
import { fail, message, notePath, object, ok, parseDirectory, planPath, taskPath, type Result } from "./protocol.ts"

function inline(tokens: Token[], style: Omit<Span, "text"> = {}): Span[] {
  return tokens.flatMap<Span>(token => {
    switch (token.type) {
      case "checkbox": return []
      case "strong": return inline(token.tokens ?? [], { ...style, bold: true })
      case "em": return inline(token.tokens ?? [], { ...style, italic: true })
      case "del": return inline(token.tokens ?? [], { ...style, strike: true })
      case "link": return inline(token.tokens ?? [], { ...style, href: token.href })
      case "image": return [{ ...style, image: token.href, text: token.text || token.href }]
      case "codespan": return [{ ...style, mono: true, text: token.text }]
      case "br": return [{ ...style, text: "\n" }]
      case "html": return [{ ...style, text: /^<br\s*\/?>$/i.test(token.raw) ? "\n" : token.raw }]
      case "escape": return [{ ...style, text: token.text }]
      default: return [{ ...style, text: token.raw.replace(/\n/g, " ") }]
    }
  })
}

function markdown(tokens: Token[]): Block[] {
  return tokens.flatMap<Block>(token => {
    switch (token.type) {
      case "def": case "space": case "checkbox": return []
      case "hr": return [{ kind: "rule" }]
      case "blockquote": return [{ kind: "quote", children: markdown(token.tokens ?? []) }]
      case "list": return [{
        kind: "list",
        children: token.items.map((item: Tokens.ListItem, i: number) => ({
          kind: "item", marker: item.checked ?? (token.ordered ? `${Number(token.start) + i}.` : "•"),
          children: markdown(item.tokens),
        })),
      }]
      case "table": return [{
        kind: "table", align: token.align,
        rows: [token.header, ...token.rows].map(row => row.map((cell: Tokens.TableCell) => inline(cell.tokens))),
      }]
      case "code": return [{ kind: "code", language: token.lang?.split(/\s+/)[0] ?? "", content: token.text }]
      case "heading": return [{ kind: "text", heading: token.depth, spans: inline(token.tokens ?? []) }]
      case "paragraph": case "text": return [{ kind: "text", heading: 0, spans: inline(token.tokens ?? [token]) }]
      default: return [{ kind: "text", heading: 0, spans: [{ text: token.raw }] }]
    }
  })
}

async function workplaceRoot(directory: string) {
  try {
    const { stdout } = await promisify(execFile)("git", ["worktree", "list", "--porcelain", "-z"], {
      cwd: directory,
      env: { ...process.env, LC_ALL: "C" },
    })
    const [entry, kind] = stdout.split("\0", 2)
    if (!entry.startsWith("worktree ") || kind === "bare") return fail("No main Git checkout for Workplace.")
    return ok(entry.slice("worktree ".length))
  } catch (error) {
    if (error instanceof Error && "stderr" in error && typeof error.stderr === "string" &&
      error.stderr.startsWith("fatal: not a git repository")) return ok(directory)
    return fail(message(error))
  }
}

type Listener = (paths: string[]) => void
const watchers = new Map<string, { listeners: Set<Listener>; close: () => void }>()

function watchWorkplace(root: string, directory: string, listener: Listener) {
  const folder = join(root, directory)
  let shared = watchers.get(folder)
  if (!shared) {
    const listeners = new Set<Listener>()
    const paths = new Set<string>()
    let watcher: FSWatcher | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let delay = 250
    let closed = false
    function failed(error: unknown) {
      if (closed || retry) return
      console.error("Workplace watcher failed", error)
      clearTimeout(timer)
      watcher?.close()
      watcher = undefined
      paths.clear()
      retry = setTimeout(() => {
        retry = undefined
        if (closed) return
        if (!start()) return
        for (const notify of listeners) notify([])
      }, delay)
      delay = Math.min(delay * 2, 10000)
    }
    function start(): boolean {
      try {
        subscribe()
        return true
      } catch (error) {
        failed(error)
        return false
      }
    }
    function subscribe() {
      let target = root
      let missing: string | undefined
      for (const part of directory.split("/")) {
        const next = join(target, part)
        if (!lstatSync(next, { throwIfNoEntry: false })?.isDirectory()) {
          missing = part
          break
        }
        target = next
      }
      const current = watch(target, { recursive: !missing, persistent: false }, (_, file) => {
        if (closed || current !== watcher) return
        delay = 250
        if (missing && file && file !== missing) return
        const path = file?.replaceAll("\\", "/")
        const document = path && (planPath.test(path) || taskPath.test(path) || notePath.test(path))
        if (!missing && path && !document && path !== directory.split("/").pop() && path !== "tasks" && path !== "plans") return
        paths.add(!missing && document ? `${directory}/${path}` : "")
        clearTimeout(timer)
        timer = setTimeout(() => {
          const changed = paths.has("") ? [] : [...paths]
          paths.clear()
          if (!changed.length) {
            current.close()
            start()
          }
          for (const notify of listeners) notify(changed)
        }, 100)
      })
      watcher = current
      current.on("error", error => {
        if (current === watcher) failed(error)
      })
    }
    shared = { listeners, close: () => {
      closed = true
      clearTimeout(timer)
      clearTimeout(retry)
      watcher?.close()
    } }
    watchers.set(folder, shared)
    start()
  }
  shared.listeners.add(listener)
  return () => {
    shared.listeners.delete(listener)
    if (!shared.listeners.size && watchers.get(folder) === shared) {
      shared.close()
      watchers.delete(folder)
    }
  }
}

const rpc = Rpc.define({
  id: "workplace",
  methods: {
    list: { input: { type: "object" }, output: { type: "object" } },
    open: { input: { type: "object", properties: { path: { type: "string" }, format: { type: "string" } }, required: ["path"] }, output: { type: "object" } },
  },
  events: { changed: { schema: { type: "object", properties: { paths: { type: "array", items: { type: "string" } } }, required: ["paths"] } } },
})

export default Plugin.define({
  id: "workplace",
  async setup(ctx) {
    const directory = ctx.location.project?.directory ?? ctx.location.directory
    const configured = parseDirectory(ctx.options?.path)
    let unsubscribe: (() => void) | undefined
    let disposed = false
    const notify = (paths: string[]) => {
      registration.events.emit("changed", { paths }).catch(error => console.error("Workplace event failed", error))
    }
    async function run<T>(operation: (root: string, folder: string) => Promise<Result<T>>) {
      if (!configured.ok) return configured
      const root = await workplaceRoot(directory)
      if (!root.ok) return root
      const path = root.value
      if (!disposed && !watchers.get(join(path, configured.value))?.listeners.has(notify)) {
        unsubscribe?.()
        unsubscribe = watchWorkplace(path, configured.value, notify)
      }
      const result = await operation(path, configured.value)
      return result.ok ? result.value : result
    }
    const methods = {
      list: () => run(list),
      open: async (input: unknown) => {
        if (!object(input) || typeof input.path !== "string") return fail("Invalid path")
        const path = input.path
        const doc = await run((root, folder) => open(root, path, folder))
        if (input.format !== "blocks" || !("body" in doc)) return doc
        return { ...doc, blocks: markdown(lexer(doc.body)) }
      },
    }
    const registration = await ctx.rpc.register(rpc, methods)
    const skill = fileURLToPath(new URL("./skills/workplace/SKILL.md", import.meta.url))
    const content = await readFile(skill, "utf8")
    await ctx.skill.transform(editor => {
      editor.add({
        id: Skill.ID.make("workplace"),
        name: Skill.Name.make("workplace"),
        description: "Use when reading, creating or updating Workplace plans, briefs, specs, local tasks, project notes or progress, including from linked worktrees.",
        path: Skill.Info.fields.path.make(skill),
        content: content.replace("{{directory}}", configured.ok ? configured.value : "invalid: check plugin options.path"),
      })
    })
    await ctx.tool.transform(editor => {
      for (const [name, description] of [
        ["workplace_list", "List Workplace plans, linked tasks, notes, warnings and the resolved root."],
        ["workplace_open", "Read a Workplace document using its project-relative path from workplace_list."],
        ["workplace_check", "Check Workplace plans and tasks for read errors and broken parent links."],
      ]) {
        editor.add({
          name, description,
          input: { type: "object", additionalProperties: false, ...(name === "workplace_open"
            ? { properties: { path: { type: "string" } }, required: ["path"] } : { properties: {} }) },
          execute: async (input, context) => {
            if (name === "workplace_open") return { content: JSON.stringify(await methods.open(input)) }
            const result = await run(async (root, folder) => {
              const listing = await (name === "workplace_check" ? check : list)(root, folder)
              if (!listing.ok) return listing
              return ok({ root: join(root, folder), ...listing.value, ...(name === "workplace_list" ? { sessionId: context.sessionID } : {}) })
            })
            return { content: JSON.stringify(result) }
          },
        })
      }
    })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  },
})
