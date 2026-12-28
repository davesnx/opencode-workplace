import { Plugin, Skill } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { execFile } from "node:child_process"
import { lstatSync, watch, type FSWatcher } from "node:fs"
import { join } from "node:path"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { check, list, open } from "./documents.ts"
import { fail, message, notePath, object, ok, parseDirectory, planPath, taskPath, type Result } from "./protocol.ts"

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
    open: { input: { type: "object", properties: { path: { type: "string" } }, required: ["path"] }, output: { type: "object" } },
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
        return run((root, folder) => open(root, path, folder))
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
          execute: async input => {
            if (name === "workplace_open") return { content: JSON.stringify(await methods.open(input)) }
            const result = await run(async (root, folder) => {
              const listing = await (name === "workplace_check" ? check : list)(root, folder)
              if (!listing.ok) return listing
              return ok({ root: join(root, folder), ...listing.value })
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
