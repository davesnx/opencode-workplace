import { Plugin } from "@opencode/plugin"
import { Rpc } from "@opencode/plugin/rpc"
import { execFile } from "node:child_process"
import { lstatSync, watch, type FSWatcher } from "node:fs"
import { join } from "node:path"
import { promisify } from "node:util"
import { list, open } from "./documents.ts"
import { fail, message, object, ok, type Result } from "./protocol.ts"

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

function watchWorkplace(root: string, listener: Listener) {
  const folder = join(root, ".workplace")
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
      const exists = lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === true
      const current = watch(exists ? folder : root, { recursive: exists, persistent: false }, (_, file) => {
        if (closed || current !== watcher) return
        delay = 250
        if (!exists && file && file !== ".workplace") return
        const path = file?.replaceAll("\\", "/")
        if (exists && path && !/^(tasks|plans)(\/[^/]+\.md)?$|^\.workplace$|^[^/.][^/]*\.md$/i.test(path)) return
        paths.add(exists && path && /\.md$/i.test(path) ? `.workplace/${path}` : "")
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
    let unsubscribe: (() => void) | undefined
    let disposed = false
    const notify = (paths: string[]) => {
      registration.events.emit("changed", { paths }).catch(error => console.error("Workplace event failed", error))
    }
    async function run<T>(operation: (root: string) => Promise<Result<T>>) {
      const root = await workplaceRoot(directory)
      if (!root.ok) return root
      const path = root.value
      if (!disposed && !watchers.get(join(path, ".workplace"))?.listeners.has(notify)) {
        unsubscribe?.()
        unsubscribe = watchWorkplace(path, notify)
      }
      const result = await operation(path)
      return result.ok ? result.value : result
    }
    const registration = await ctx.rpc.register(rpc, {
      list: () => run(list),
      open: async input => {
        if (!object(input) || typeof input.path !== "string") return fail("Invalid path")
        const path = input.path
        return run(root => open(root, path))
      },
    })
    return () => {
      disposed = true
      unsubscribe?.()
    }
  },
})
