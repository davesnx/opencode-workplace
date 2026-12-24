import { expect, mock, test, spyOn } from "bun:test"
import * as fs from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { list, open } from "./documents.ts"
import { decodeList, decodeOpen } from "./validation.ts"

const plan = ".workplace/plans/example_PLAN.md"
const task = ".workplace/tasks/01-example.md"
const content = "# Child\nPlan: ../plans/example_PLAN.md\nStatus: Done"
const base = { title: "Example", task: false, special: false, parent: "", state: "", done: false, steps: [], tasks: [], warnings: [], body: "Text", absolutePath: "/example" }
const child = { ...base, task: true, path: task, parent: plan, title: "Child" }

test("rejects non-JSON parent titles, invalid steps and mismatched paths", () => {
  expect(() => decodeOpen({ ...child, parentTitle: undefined }, task)).toThrow("open.parentTitle")
  expect(() => decodeOpen({ ...child, steps: [{ done: "false" }] }, task)).toThrow("open.steps[0].done")
  expect(() => decodeOpen(child, plan)).toThrow("open.path")
})

test("unreadable and unlinked tasks leave valid documents usable and recover after repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "workplace-"))
  const write = (path: string, text: string | Uint8Array) => Bun.write(join(root, path), text)
  try {
    await write(plan, "# Example")
    await write(task, content)
    await write(".workplace/status.md", "# Notes")
    const bad = ".workplace/tasks/02-bad.md"
    const missing = ".workplace/tasks/03-missing.md"
    const stale = ".workplace/tasks/04-stale.md"
    await write(bad, new Uint8Array([255, 254, 65, 0]))
    await write(missing, "# Missing")
    await write(stale, content.replace("example_PLAN", "gone_PLAN"))
    const result = await list(root)
    expect(result.special).toEqual([".workplace/status.md"])
    expect(result.documents[0].tasks.map(t => t.path)).toEqual([task])
    for (const path of [bad, missing, stale]) expect(result.warnings.join()).toContain(path)
    const opened = await open(root, plan)
    expect(opened.warnings).toEqual(result.warnings)
    expect(opened).toStrictEqual(JSON.parse(JSON.stringify(opened)))
    await expect(open(root, bad)).rejects.toThrow()
    for (const path of [bad, missing, stale]) await write(path, content)
    expect((await list(root)).warnings).toEqual([])
    expect((await open(root, plan)).tasks).toHaveLength(4)
    await write(plan, "# Renamed")
    expect((await open(root, task)).parentTitle).toBe("Renamed")
    await rm(join(root, plan))
    expect((await open(root, task)).parentTitle).toBeUndefined()
    expect((await open(root, task)).warnings).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the terminal picker reloads after reading and returns home if the plan disappears", async () => {
  mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
  const { default: plugin } = await import("./tui.ts")
  let state = "Todo"
  let removed = false
  const choices = [plan, task, task, undefined]
  const seen: string[] = []
  const run = mock()
  plugin.setup({
    location: {},
    keymap: { layer: (layer: () => { commands: { run: () => Promise<void> }[] }) => run.mockImplementation(layer().commands[0].run) },
    client: { rpc: { call: async ({ method, input }: { method: string; input: { path?: string } }) => {
      const doc = { ...base, path: plan, tasks: [{ ...child, state }] }
      if (method === "list") return { output: { documents: removed ? [] : [doc], special: [".workplace/status.md"], warnings: [] } }
      if (removed) throw new Error("Document unavailable")
      return { output: input.path === plan ? doc : child }
    } } },
    ui: {
      dialog: {
        select: async ({ options }: { options: { value: string; description?: string }[] }) => {
          seen.push(options.find(o => o.value === task)?.description ?? "home")
          return choices.shift()
        },
        alert: async () => { removed = state === "Done"; state = "Done" },
      },
      toast: { show() {} },
    },
  })
  await run()
  expect(seen).toEqual(["home", "Todo", "Done", "home"])
})

test("the panel retries cold starts and refreshes a changed parent while reading a task", async () => {
  let calls = 0
  let title = "First"
  let job: Promise<void> | undefined
  const signal = { Connect() {}, Fire() {}, Version() { return 1 } }
  const connect = mock()
  const panel = mock()
  const parent = { ...base, path: plan, title, tasks: [child], steps: [{ done: true }] }
  const note = ".workplace/status.md"
  let broken = true
  const server = {
    Route: () => ({ directory: "/project" }), RouteChanged: signal, Connected: signal,
    OnEvent: () => ({ Connect: connect }), RequestAsync: async () => ({}),
    RpcAsync: async (_: string, method: string, input: { path?: string }) => {
      if (++calls <= 2) return { ok: false, json: { type: "rpc.unavailable" } }
      if (input.path === note) {
        if (broken) return { ok: false, json: { message: 'Expected JSON value\n  at ["parentTitle"]' } }
        return { ok: true, json: { output: { ...base, special: true, path: note, title: "Status" } } }
      }
      const output = method === "list" ? { documents: [parent], special: [note], warnings: [] }
        : input.path === plan ? parent : { ...child, parentTitle: title }
      return { ok: true, json: { output } }
    },
  }
  const ctx = { GetService: () => server, AddCommand() {}, AddPanel: panel, CreateSignal: () => signal }
  const box = (props: object, children: object[]) => [props, ...children]
  const ui = new Proxy({ row: box, col: box }, { get: (target, key) => Reflect.get(target, key) ?? ((x: unknown) => x) })
  const runtime = { wait: async () => 0, spawn: (f: () => Promise<void>) => { job = f() } }
  const src = await Bun.file(join(import.meta.dir, "init.ts")).text()
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(src.slice(src.indexOf("plugin.defineWindow")))
  new Function("plugin", "task", "ui", "decodeList", "decodeOpen", js)(
    { defineWindow: (f: (context: typeof ctx) => void) => f(ctx) }, runtime, ui, decodeList, decodeOpen,
  )
  const view = panel.mock.calls[0][0]
  const render = () => view.render({ Memo: (_: string, __: string, f: () => unknown) => f(), Handler: (f: unknown) => f }, {}).flat(Infinity)
  view.onFocus()
  await job
  expect(render()).toContainEqual(expect.objectContaining({ icon: "file:status.md", text: "status" }))
  await render().find((o: { icon?: string }) => o.icon === "file:status.md").onPress()
  expect(render()).toContain("There has been a problem with opening this file.")
  expect(render()).toContain(note)
  expect(render()).toContainEqual(expect.objectContaining({ content: 'Expected JSON value\n  at ["parentTitle"]' }))
  broken = false
  await render().find((o: { text?: string }) => o.text === "Retry").onPress()
  expect(render()).toContain("Status")
  expect(render()).toContain(note)
  await render().find((o: { label?: string }) => o.label === "Workplace").onPress()
  expect(render()).toContain("0/1 tasks")
  for (const key of [plan, task]) {
    render().find((o: { key?: string }) => o.key === key).onPress()
    await job
    if (key === plan) expect(render()).toContain("100% steps")
  }
  title = "Renamed"
  connect.mock.calls[0][0]({ data: { paths: [plan] } })
  await job
  expect(render()).toContain(title)
})

test("shared watchers recover both subscribers and cancel retries on disposal", async () => {
  const define = (plugin: unknown) => plugin
  mock.module("@opencode/plugin", () => ({ Plugin: { define } }))
  mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define } }))
  const error = mock()
  const watcher = { close: mock(), on: error }
  const watch = spyOn(fs, "watch").mockImplementation(mock(() => watcher))
  const log = spyOn(console, "error").mockImplementation(() => {})
  const dispose: (() => void)[] = []
  try {
    const { default: plugin } = await import("./server.ts")
    const notifications: string[] = []
    for (const name of ["one", "two"]) {
      const register = mock(() => ({ events: { emit: async () => notifications.push(name) } }))
      dispose.push(await plugin.setup({ location: { directory: import.meta.dir }, rpc: { register } }))
      await register.mock.calls[0][1].list()
    }
    expect(watch).toHaveBeenCalledTimes(1)
    error.mock.calls[0][1](new Error("lost watcher"))
    await Bun.sleep(320)
    expect(notifications).toEqual(["one", "two"])
    error.mock.calls[1][1](new Error("lost watcher"))
    for (const close of dispose.splice(0)) close()
    await Bun.sleep(560)
    expect(watch).toHaveBeenCalledTimes(2)
  } finally {
    for (const close of dispose) close()
    watch.mockRestore()
    log.mockRestore()
  }
})
