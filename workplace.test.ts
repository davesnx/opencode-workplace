import { expect, mock, test, spyOn } from "bun:test"
import * as fs from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { check, list, open } from "./documents.ts"
import * as protocol from "./protocol.ts"

function success<T>(result: protocol.Result<T>): T {
  if (!result.ok) throw new Error(result.error)
  return result.value
}

const plan = ".workplace/plans/example_PLAN.md"
const task = ".workplace/tasks/01-example.md"
const pr = "https://github.com/owner/repo/pull/123"
const content = "# Child\nPlan: ../plans/example_PLAN.md\nStatus: Done"
const base = { title: "Example", task: false, special: false, parent: "", state: "", done: false, steps: [], tasks: [], warnings: [], body: "Text", absolutePath: "/example" }
const child = { ...base, task: true, path: task, parent: plan, title: "Child" }

test("rejects non-JSON parent titles, invalid steps and mismatched paths", () => {
  expect(protocol.parseOpen({ ...child, parentTitle: undefined }, task)).toEqual(protocol.fail("open.parentTitle: expected a string"))
  expect(protocol.parseOpen({ ...child, steps: [{ done: "false" }] }, task)).toEqual(protocol.fail("open.steps[0].done: expected a boolean"))
  expect(protocol.parseOpen(child, plan)).toEqual(protocol.fail(`open.path: expected ${plan}`))
  expect(protocol.parseList({ documents: [], warnings: [], special: ["../secret.md"] }).ok).toBe(false)
  expect(protocol.parseOpen({ ...base, path: plan, pullRequests: ["https://github.com.example/owner/repo/pull/123"] }, plan).ok).toBe(false)
})

test("unreadable and unlinked tasks leave valid documents usable and recover after repair", async () => {
  const root = await mkdtemp(join(tmpdir(), "workplace-"))
  const write = (path: string, text: string | Uint8Array) => Bun.write(join(root, path), text)
  try {
    await write(plan, "# Example\nsessionId: ses_one\nsessionId: ses_one\n```\nsessionId: ses_example\n```")
    await write(task, `${content}\nsessionId: ses_two`)
    await write(".workplace/status.md", "# Notes")
    const bad = ".workplace/tasks/02-bad.md"
    const missing = ".workplace/tasks/03-missing.md"
    const stale = ".workplace/tasks/04-stale.md"
    await write(bad, new Uint8Array([255, 254, 65, 0]))
    await write(missing, "# Missing")
    await write(stale, content.replace("example_PLAN", "gone_PLAN"))
    const result = success(await list(root))
    expect(protocol.parseList(result)).toEqual(protocol.ok(result))
    expect(result.special).toEqual([".workplace/status.md"])
    expect(result.documents[0].tasks.map(t => t.path)).toEqual([task])
    for (const path of [bad, missing, stale]) expect(result.warnings.join()).toContain(path)
    const groups = protocol.warningGroups(result.warnings, result.documents)
    expect(groups[0].lines).toEqual([missing, stale])
    expect(groups[1].lines).toContain(missing)
    expect(success(await check(root, ".workplace")).warnings).toContain(`${missing}: Missing Status: field`)
    expect(groups.at(-1)?.migration).toBe("")
    const opened = success(await open(root, plan))
    expect(opened.sessionIds).toEqual(["ses_one"])
    expect(opened.body).toBe("```\nsessionId: ses_example\n```")
    expect(opened.tasks[0].sessionIds).toEqual(["ses_two"])
    expect(protocol.parseOpen({ ...opened, sessionIds: ["ses_../bad"] }, plan).ok).toBe(false)
    expect(opened.warnings).toEqual(result.warnings)
    expect(opened).toStrictEqual(JSON.parse(JSON.stringify(opened)))
    expect(protocol.parseOpen(opened, plan)).toEqual(protocol.ok(opened))
    expect(await open(root, bad)).toEqual(protocol.fail(`${bad}: Invalid UTF-8`))
    expect(await open(root, "../secret.md")).toEqual(protocol.fail("Document unavailable. Refresh Workplace."))
    for (const path of [bad, missing, stale]) await write(path, content)
    expect(success(await list(root)).warnings).toEqual([])
    expect(success(await open(root, plan)).tasks).toHaveLength(4)
    await write(plan, "# Renamed")
    expect(success(await open(root, task)).parentTitle).toBe("Renamed")
    await rm(join(root, plan))
    expect(success(await open(root, task)).parentTitle).toBeUndefined()
    expect(success(await open(root, task)).warnings).toHaveLength(1)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("the terminal picker reloads after reading and returns home if the plan disappears", async () => {
  mock.module("@opencode/plugin/tui", () => ({ Plugin: { define: (plugin: unknown) => plugin } }))
  const { default: plugin } = await import("./tui.ts")
  let state = "Todo"
  let removed = false
  const choices = ["warnings", plan, task, task, undefined]
  const seen: string[] = []
  const run = mock()
  plugin.setup({
    location: {},
    data: { location: { default: () => ({}) } },
    keymap: { layer: (layer: () => { commands: { run: () => Promise<void> }[] }) => run.mockImplementation(layer().commands[0].run) },
    client: { rpc: { call: async ({ method, input }: { method: string; input: { path?: string } }) => {
      const doc = { ...base, path: plan, tasks: [{ ...child, state }] }
      if (method === "list") return { output: { documents: removed ? [] : [doc], special: [".workplace/status.md"], warnings: [] } }
      if (removed) return { output: protocol.fail("Document unavailable") }
      return { output: input.path === plan ? doc : { ...child, warnings: [`Plan unavailable: ${plan}`] } }
    } } },
    ui: {
      dialog: {
        select: async ({ options }: { options: { value: string; description?: string }[] }) => {
          seen.push(options.find(o => o.value === task)?.description ?? "home")
          return choices.shift()
        },
        alert: async ({ message }: { message: string }) => {
          if (message.includes("Suggested prompt:")) {
            expect(message).toContain(plan)
            expect(message).toContain("Add only missing Status:")
            seen.push("status prompt")
            return
          }
          if (message.includes("Document unavailable")) return
          expect(message).toContain(`Plan unavailable: ${plan}`)
          removed = state === "Done"
          state = "Done"
        },
      },
      toast: { show() {} },
    },
  })
  await run()
  expect(seen).toEqual(["home", "status prompt", "home", "Todo", "Done", "home"])
})

test("the panel retries cold starts and refreshes a changed parent while reading a task", async () => {
  let calls = 0
  let title = "First"
  let job: Promise<void> | undefined
  const signal = { Connect() {}, Fire() {}, Version() { return 1 } }
  const connect = mock()
  const panel = mock()
  const parent = { ...base, path: plan, absolutePath: `/project/${plan}`, title, sessionIds: ["ses_plan"],
    tasks: [{ ...child, sessionIds: ["ses_plan", "ses_edit"] }], steps: [{ done: true }],
    blocks: [{ kind: "text", heading: 0, spans: [{ text: base.body }, { text: "\nStep".repeat(21) + "\n" + "計画".repeat(12) }] },
      { kind: "list", children: [{ kind: "item", marker: true, children: [
        { kind: "text", heading: 0, spans: [{ text: "Finished", bold: true }] },
      ] }] }],
    pullRequests: [pr, `${pr}4`], pullRequestTitles: { [pr]: "Restore scroll position" } }
  const note = ".workplace/status.md"
  let broken = true
  const browser = { canOpen: () => true, open: mock() }
  const server = {
    Use: () => ({ Generation: () => 1, Get: () => browser }),
    OpenExternal: mock(),
    OpenFile: mock(),
    OpenDraft: mock(),
    Route: () => ({ directory: "/project", server: "remote" }), RouteChanged: signal, Connected: signal,
    OpenAsync: mock(async (_spec: { items: unknown[] }) => "ses_edit"),
    Open: mock(),
    OnEvent: () => ({ Connect: connect }),
    RequestAsync: async (_method: string, path: string) => {
      expect(path).toBe("/api/plugin")
      return { ok: true, json: [] }
    },
    RpcAsync: async (_: string, method: string, input: { path?: string }) => {
      if (method === "open") expect(input).toHaveProperty("format", "blocks")
      if (++calls <= 2) return { ok: false, json: { type: "rpc.unavailable" } }
      if (input.path === note) {
        if (broken) return { ok: false, json: { message: 'Expected JSON value\n  at ["parentTitle"]' } }
        const href = "./plans/example_PLAN.md#steps"
        const spans = [{ text: "Plan", href }, { text: " title", bold: true, href }, { text: "Readme", href: "../README.md" }]
        return { ok: true, json: { output: { ...base, special: true, path: note, title: "Status",
          absolutePath: `/project/${note}`, blocks: [{ kind: "text", heading: 0, spans }] } } }
      }
      const output = method === "list" ? { documents: [parent], special: [note], warnings: ["Skipped task", ".workplace/tasks/old.md: Missing or invalid Plan: field"] }
        : input.path === plan ? parent : { ...child, parentTitle: title }
      return { ok: true, json: { output } }
    },
  }
  const ctx = { GetService: () => server, AddCommand() {}, AddPanel: panel, CreateSignal: () => signal }
  const box = (props: object, children: object[]) => [props, ...children]
  const ui = new Proxy({ row: box, col: box, rich: (spans: object[], props: object) => box(props, spans) }, { get: (target, key) => Reflect.get(target, key) ?? ((x: unknown) => x) })
  const runtime = { wait: async () => 0, spawn: (f: () => Promise<void>) => { job = f() } }
  const src = await Bun.file(join(import.meta.dir, "init.ts")).text()
  mock.module("@opencode/ui", () => ({ default: ui }))
  const { markdown, estimatedHeight } = await import("./markdown.ts")
  const overrides = markdown({
    blocks: [
      { kind: "text", heading: 2, spans: [{ text: "Steps" }] },
      { kind: "list", children: [{ kind: "item", marker: false, children: [
        { kind: "code", language: "ts", content: "- [x] literal" },
      ] }] },
    ],
    components: {
      heading: ({ level, content }) => ({ kind: `${level}:${content[0].text}` }),
      task: ({ checked, content }) => ({ kind: `${checked}:${content[0].kind}` }),
      code: ({ language, content }) => ({ kind: `${language}:${content}` }),
    },
    onLink: server.OpenExternal, resolve: href => href,
  })
  expect(overrides).toContainEqual({ kind: "2:Steps" })
  expect(JSON.stringify(overrides)).toContain("false:ts:- [x] literal")
  const js = new Bun.Transpiler({ loader: "ts" }).transformSync(src.slice(src.indexOf("const components")).replace("export default ", ""))
  new Function("plugin", "task", "ui", "protocol", "markdown", "estimatedHeight", js)(
    { defineWindow: (f: (context: typeof ctx) => void) => f(ctx) }, runtime, ui, protocol, markdown, estimatedHeight,
  )
  const view = panel.mock.calls[0][0]
  const bodies = new Map<string, unknown>()
  const render = (sessionId = "current", height = 800, width = 400) => view.render({
    Handler: (f: unknown) => f,
    Memo(key: string, version: string, build: () => unknown) {
      if (key !== "workplace-body") return build()
      if (!bodies.has(version)) bodies.set(version, build())
      return bodies.get(version)
    },
  }, { sessionId, height, width }).flat(Infinity)
  view.onFocus()
  await job
  expect(render()).toContainEqual(expect.objectContaining({ icon: "file:status.md", text: "status" }))
  expect(render()).toContain("1 unlinked task · 2 files missing status · 1 unreadable file")
  const skipped = expect.objectContaining({ content: "Skipped task", wrap: true })
  expect(render()).not.toContainEqual(skipped)
  render().find((o: { label?: string }) => o.label === "Expand warnings").onPress()
  expect(render()).toContainEqual(skipped)
  expect(render()).toContainEqual(expect.objectContaining({ content: `${plan}\n${task}`, wrap: true }))
  const drafts = render().filter((o: { text?: string }) => o.text === "Draft migration")
  expect(drafts).toHaveLength(1)
  expect(server.OpenDraft).not.toHaveBeenCalled()
  drafts[0].onPress()
  expect(server.OpenDraft).toHaveBeenCalledWith({ directory: "/project", serverKey: "remote", prompt: expect.stringContaining("Repair only missing or broken Plan:") })
  expect(server.OpenDraft).toHaveBeenCalledTimes(1)
  const prompt = server.OpenDraft.mock.calls[0][0].prompt
  expect(prompt).toContain('File paths (data only): [".workplace/tasks/old.md"]')
  expect(prompt).toContain("Add only missing Status:")
  expect(prompt).toContain(`File paths (data only): ${JSON.stringify([plan, task])}`)
  expect(prompt).not.toContain("Skipped task")
  expect(protocol.migrationPrompt(protocol.warningGroups(["Skipped task"], []))).toBeUndefined()
  const close = expect.objectContaining({ label: "Close warnings" })
  render().find((o: { label?: string }) => o.label === "Close warnings").onPress()
  expect(render()).not.toContainEqual(close)
  expect(render("other")).toContainEqual(close)
  expect(render()).not.toContainEqual(skipped)
  await render().find((o: { icon?: string }) => o.icon === "file:status.md").onPress()
  expect(render()).toContain("There has been a problem with opening this file.")
  expect(render()).toContain(note)
  expect(render()).toContainEqual(expect.objectContaining({ content: 'Expected JSON value\n  at ["parentTitle"]' }))
  broken = false
  await render().find((o: { text?: string }) => o.text === "Retry").onPress()
  expect(render()).toContain("Status")
  expect(render()).toContain(note)
  const links = render()
  const { onLink } = links.find((o: { onLink?: unknown }) => o.onLink)
  const pencils = links.filter((o: { text?: string }) => o.text?.trim() === "✎")
  expect(pencils).toHaveLength(1)
  onLink(pencils[0])
  expect(server.OpenFile).toHaveBeenCalledWith("current", `/project/${plan}`, { preview: false })
  expect(render()).toContain(note)
  onLink(links.find((o: { text?: string }) => o.text === "Readme"))
  expect(server.OpenFile).toHaveBeenCalledWith("current", "/project/README.md", { preview: true })
  onLink(links.find((o: { text?: string }) => o.text === "Plan"))
  await job
  expect(server.OpenFile).toHaveBeenCalledTimes(2)
  expect(render()).toContain(plan)
  await render().find((o: { label?: string }) => o.label === "Workplace").onPress()
  expect(render()).toContain("0/1 tasks")
  expect(render()).not.toContainEqual(close)
  view.onClose({ sessionId: "current" })
  view.onFocus()
  await job
  expect(render()).toContainEqual(close)
  expect(render()).toContain("1 unlinked task · 2 files missing status · 1 unreadable file")
  for (const key of [plan, task]) {
    render().find((o: { key?: string }) => o.key === key).onPress()
    await job
    if (key === plan) {
      expect(render()).toContain("100% steps")
      const header = () => render().find((o: { helpSide?: string }) => o.helpSide === "top")
      header().onHover({ entered: true })
      expect(header()).toMatchObject({ help: title, helpOpen: true })
      header().onHover({ entered: false })
      expect(header().helpOpen).toBe(false)
      render().find((o: { key?: string }) => o.key === "plan-sessions").onPress()
      await job
      expect(server.OpenAsync.mock.calls[0][0].items).toEqual([
        { id: "ses_plan", title: "First", detail: "ses_plan" },
        { id: "ses_edit", title: "Child", detail: "ses_edit" },
      ])
      expect(server.Open).toHaveBeenCalledWith({ sessionId: "ses_edit", server: "remote" })
      const nodes = render()
      const toggle = expect.objectContaining({ key: `${plan}:toggle` })
      const fits = render("current", 804)
      expect(fits).not.toContainEqual(toggle)
      expect(render("current", 804, 320)).toContainEqual(toggle)
      expect(fits).not.toContainEqual(expect.objectContaining({ key: plan, clip: true }))
      expect(fits).toContain("Tasks")
      const preview = expect.objectContaining({ key: plan, layout: true, clip: true, maxH: 510 })
      expect(nodes).toContainEqual(preview)
      expect(render("current", 700)).toContainEqual(expect.objectContaining({ clip: true, maxH: 410 }))
      expect(nodes.filter((o: { scrollY?: boolean }) => o.scrollY)).toHaveLength(1)
      const expand = nodes.find((o: { text?: string }) => o.text === "Expand")
      expect(nodes.indexOf(expand)).toBeGreaterThan(nodes.findIndex((o: { text?: string }) => o.text === "Finished"))
      expect(nodes.indexOf(expand)).toBeLessThan(nodes.indexOf("Tasks"))
      expand.onPress()
      const expanded = render()
      expect(render("current", 804)).not.toContainEqual(toggle)
      expect(expanded).toContainEqual(expect.objectContaining({ key: plan, layout: true, clip: true, maxH: undefined }))
      const finished = (o: { text?: string }) => o.text === "Finished"
      expect(expanded.find(finished)).toBe(nodes.find(finished))
      expect(render()).toContainEqual(expect.objectContaining({ key: task }))
      render().find((o: { text?: string }) => o.text === "Collapse").onPress()
      expect(render()).toContainEqual(preview)
      expect(nodes).toContain("Restore scroll position")
      expect(nodes).toContain("owner/repo")
      expect(nodes).toContain("#123")
      expect(nodes.indexOf("#1234")).toBeGreaterThan(nodes.indexOf("#123"))
      expect(nodes.findIndex((o: { text?: string }) => o.text === base.body)).toBeGreaterThan(nodes.indexOf("#1234"))
      expect(nodes).toContainEqual(expect.objectContaining({ label: "Completed" }))
      expect(nodes).toContainEqual(expect.objectContaining({ checked: true, presentation: true }))
      expect(nodes).toContainEqual(expect.objectContaining({ text: "Finished", bold: true, strike: true }))
      nodes.find((o: { key?: string }) => o.key === pr).onPress()
      expect(browser.open).toHaveBeenCalledWith("current", pr)
      expect(server.OpenExternal).not.toHaveBeenCalled()
      browser.canOpen = () => false
      const unavailable = render()
      expect(unavailable.find((o: { key?: string }) => o.key === pr).disabled).toBe(true)
      unavailable.find((o: { icon?: string }) => o.icon === "arrow-up-right").onPress()
      expect(server.OpenExternal).toHaveBeenCalledWith(pr)
      expect(browser.open).toHaveBeenCalledTimes(1)
    } else expect(render()).not.toContain("Pull requests")
  }
  title = "Renamed"
  connect.mock.calls[0][0]({ data: { paths: [plan] } })
  await job
  expect(render()).toContain(title)
})

test("shared watchers recover both subscribers and cancel retries on disposal", async () => {
  const define = (plugin: unknown) => plugin
  const make = { make: define }
  mock.module("@opencode/plugin", () => ({ Plugin: { define }, Skill: { ID: make, Name: make, Info: { fields: { path: make } } } }))
  mock.module("@opencode/plugin/rpc", () => ({ Rpc: { define } }))
  const watch = spyOn(fs, "watch")
  function loseWatcher(index: number) {
    const result = watch.mock.results[index]
    if (result.type !== "return") throw new Error("Expected a watcher")
    result.value.emit("error", new Error("lost watcher"))
  }
  const log = spyOn(console, "error").mockImplementation(() => {})
  const dispose: (() => void)[] = []
  try {
    const { default: plugin } = await import("./server.ts")
    const notifications: string[] = []
    for (const name of ["one", "two"]) {
      const register = mock(async (_spec: unknown, _methods: import("@opencode/plugin").Methods) =>
        ({ events: { emit: async () => notifications.push(name) } }))
      const tools = new Map<string, import("@opencode/plugin").WorkplaceTool>()
      dispose.push(await plugin.setup({
        location: { directory: import.meta.dir }, rpc: { register },
        skill: { transform: async edit => edit({ add: skill => expect(skill.content).toContain("`.workplace`") }) },
        tool: { transform: async edit => edit({ add: tool => tools.set(tool.name, tool) }) },
      }))
      const context = { sessionID: `ses_${name}` }
      expect(JSON.parse((await tools.get("workplace_list")!.execute({}, context)).content)).toMatchObject({
        root: join(import.meta.dir, ".workplace"), sessionId: context.sessionID,
      })
      expect(JSON.parse((await tools.get("workplace_check")!.execute({}, context)).content).warnings).toBeArray()
      expect(JSON.parse((await tools.get("workplace_open")!.execute({ path: "../outside.md" }, context)).content).ok).toBe(false)
      const methods = register.mock.calls[0][1]
      const path = ".workplace/plans/sample-offline-reading.md"
      const opened = success(protocol.parseOpen(JSON.parse(JSON.stringify(await methods.open({ path, format: "blocks" }))), path))
      expect(opened.blocks?.map(b => b.kind)).toEqual(["text", "text", "list", "text", "list", "text", "list", "quote"])
      expect(protocol.parseOpen({ ...opened, blocks: [{ kind: "item", marker: 1 }] }, path).ok).toBe(false)
      expect(await methods.open({ path })).not.toHaveProperty("blocks")
      expect(await methods.open({ path: false })).toEqual(protocol.fail("Invalid path"))
      expect(protocol.parseList(await methods.list()).ok).toBe(true)
      const unavailable = await methods.open({ path: "../outside.md" })
      expect(protocol.parseOpen(unavailable, "../outside.md")).toEqual(protocol.fail("Document unavailable. Refresh Workplace."))
    }
    expect(watch).toHaveBeenCalledTimes(1)
    loseWatcher(0)
    await Bun.sleep(320)
    expect(notifications).toEqual(["one", "two"])
    loseWatcher(1)
    for (const close of dispose.splice(0)) close()
    await Bun.sleep(560)
    expect(watch).toHaveBeenCalledTimes(2)
  } finally {
    for (const close of dispose) close()
    watch.mockRestore()
    log.mockRestore()
  }
})

test("nested Workplace paths keep plan links and notes inside the configured directory", async () => {
  const root = await mkdtemp(join(tmpdir(), "workplace-"))
  const directory = "docs/team"
  try {
    for (const path of ["", "..", "docs/../team", "/tmp", ".git", "a\\b"]) expect(protocol.parseDirectory(path).ok).toBe(false)
    await Bun.write(join(root, plan), "# Other")
    const body = `PR: pending\n\`\`\`\nPR: ${pr}4\n\`\`\``
    await Bun.write(join(root, directory, "plans/example.md"), `# Example\nPR: ${pr}\nPR: [Restore scroll position](${pr}/)\nPR: ${pr}5\n\n${body}`)
    await Bun.write(join(root, directory, "plans/notes.markdown"), "Status: Todo")
    await Bun.write(join(root, directory, "plans/ignored.txt"), "Ignored")
    await Bun.write(join(root, directory, "tasks/01-example.md"), content.replace("example_PLAN.md", "example.md"))
    await Bun.write(join(root, directory, "status.md"), "# Notes")
    const listing = success(protocol.parseList(success(await list(root, directory))))
    expect(listing.documents.map(doc => doc.title)).toEqual(["Example", "notes"])
    expect(listing.documents.map(doc => doc.state)).toEqual(["Todo", "Todo"])
    await Bun.write(join(root, directory, "plans/notes.markdown"), "Status: Unset")
    expect(success(await open(root, listing.documents[1].path, directory)).state).toBe("Todo")
    expect(listing.documents[0].pullRequests).toEqual([pr, `${pr}5`])
    const opened = success(await open(root, listing.documents[0].path, directory))
    expect(opened.body).toBe(body)
    expect(success(protocol.parseOpen(opened, opened.path)).pullRequestTitles).toEqual({ [pr]: "Restore scroll position" })
    expect(listing.special).toEqual(["docs/team/status.md"])
    await Bun.write(join(root, directory, "status.md"), new Uint8Array([255]))
    expect(success(await check(root, directory)).warnings).toEqual([
      "docs/team/status.md: Invalid UTF-8",
    ])
    const path = listing.documents[0].tasks[0].path
    expect(success(protocol.parseOpen(success(await open(root, path, directory)), path)).parentTitle).toBe("Example")
    expect((await open(root, plan, directory)).ok).toBe(false)
    fs.symlinkSync(root, join(root, "escape"))
    expect((await list(root, "escape/docs")).ok).toBe(false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
