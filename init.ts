import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import { markdown, type MarkdownComponents } from "./markdown.ts"
import type { Document, OpenDocument, Summary } from "./protocol.ts"
import * as protocol from "./protocol.ts"
import { planHistory } from "./sessions.ts"

const components: Partial<MarkdownComponents> = {
  document: ({ content }) => ui.col({ px: 16, gap: 10, minW: 0 }, content),
  task: ({ content, checked }) => ui.row({ role: "listitem", align: "start", gap: 8 }, [
    ui.row({ label: checked ? "Completed" : "Incomplete", h: 21, align: "center", shrink: false }, [
      ui.checkbox({ text: "", checked, presentation: true }),
    ]),
    ui.col({ grow: 1, minW: 0, gap: 6 }, content),
  ]),
}

export default plugin.defineWindow(ctx => {
  const layout = ctx.GetService("Layout")
  const browser = ctx.GetService("Contracts").Use("browser")
  const app = ctx.GetService("App")
  const server = ctx.GetService("Server")
  const workspace = ctx.GetService("Workspace")
  const dismissed = new Set<string>()
  let details = false
  let expanded = false
  let documentVersion = 0
  const changed = ctx.CreateSignal()
  let documents: Document[] = []
  let directory = ".workplace"
  let special: string[] = []
  let warnings: string[] = []
  let selected: OpenDocument | undefined
  let busy = false
  let failure: { path?: string; message: string } | undefined
  let request = 0
  let visible = false
  let dirty = false
  let collapsed: Record<string, boolean> = {}
  let history = planHistory()
  let search = 0
  let searching = false

  function cancelSearch() {
    search++
    searching = false
  }

  async function showSessions(doc: OpenDocument) {
    const id = ++search
    const route = app.Route()
    const options = { server: route.server, directory: route.directory || ctx.GetService("Composer").Directory() }
    const active = () => id === search && visible && selected?.absolutePath === doc.absolutePath
    const get = async (path: string) => {
      const response = await server.RequestAsync("GET", path, undefined, options)
      return response.ok ? response.json : undefined
    }
    let cursor: string | undefined
    while (active()) {
      searching = true
      changed.Fire()
      const result = await history(get, doc, active, cursor).catch(() => protocol.fail("History unavailable"))
      if (id !== search) return
      searching = false
      changed.Fire()
      if (!active()) return
      const items: { id?: string; title: string; detail?: string; enabled?: boolean }[] = []
      if (result.ok) {
        items.push(...result.value.items)
        cursor = result.value.next
        if (!items.length) items.push({ title: cursor ? "No matches in this batch" : "No matching sessions", enabled: false })
        if (result.value.skipped) items.push({ title: `Unavailable sessions: ${result.value.skipped}`, enabled: false })
        if (cursor) items.push({ id: "older", title: "Search older sessions" })
      } else items.push({ title: result.error, enabled: false })
      const picked = await ctx.GetService("Menu").OpenAsync({
        anchorKey: "plan-sessions", label: "Plan sessions", align: "end", items,
      })
      if (!active() || !picked || !result.ok) return
      if (picked === "older" && cursor) continue
      if (result.value.items.some(item => item.id === picked)) ctx.GetService("Tabs").Open({ sessionId: picked, server: route.server })
      return
    }
  }

  async function fetchPage(id: number, path?: string) {
    const route = app.Route()
    const directory = route.directory || ctx.GetService("Composer").Directory()
    if (!directory) return protocol.fail("Open a project to view Workplace.")
    const method = path ? "open" : "list"
    const input = path ? { path, format: "blocks" } : {}
    const options = { directory, server: route.server }
    let status = "unknown"
    try {
      for (const delay of [0, 0.1, 0.25, 0.5, 1, 2]) {
        if (delay) await task.wait(delay)
        if (id !== request) return
        const res = await server.RpcAsync("workplace", method, input, options)
        if (id !== request) return
        const json = protocol.object(res.json) ? res.json : {}
        if (res.ok) return path ? protocol.parseOpen(json.output, path) : protocol.parseList(json.output)
        if (json.type !== "rpc.unavailable" && res.error !== "RPC is unavailable: workplace") {
          return protocol.fail(typeof json.message === "string" ? json.message : res.error || "Could not load Workplace.")
        }
        if (!delay) {
          const plugins = await server.RequestAsync("GET", "/api/plugin", undefined, options)
          if (protocol.object(plugins.json) && Array.isArray(plugins.json.data)) {
            const entries: unknown[] = plugins.json.data
            const entry = entries.find(item => protocol.object(item) && item.id === "workplace")
            status = protocol.object(entry) && protocol.object(entry.state) && typeof entry.state.status === "string"
              ? entry.state.status : "not listed"
          }
        }
      }
      return protocol.fail(`Workplace RPC unavailable (${method}).\nDirectory: ${directory}\nServer plugin: ${status}`)
    } catch (err) {
      return protocol.fail(protocol.message(err))
    }
  }

  async function load(path?: string) {
    if (path !== selected?.path) cancelSearch()
    const id = ++request
    busy = true
    failure = undefined
    changed.Fire()
    const result = await fetchPage(id, path)
    if (id !== request || !result) return
    if (!result.ok) {
      failure = { path, message: result.error }
    } else {
      if (selected?.path !== path) {
        details = false
        expanded = false
      }
      warnings = result.value.warnings
      if ("documents" in result.value) {
        selected = undefined
        documents = result.value.documents
        directory = result.value.directory
        special = result.value.special
      } else {
        selected = result.value
        documentVersion++
      }
    }
    busy = false
    changed.Fire()
    if (dirty && visible) refresh()
  }

  function refresh() {
    if (busy) {
      dirty = true
      return
    }
    dirty = false
    task.spawn(async () => { await load(failure ? failure.path : selected?.path) })
  }
  app.RouteChanged.Connect(() => {
    cancelSearch()
    history = planHistory()
    details = false
    expanded = false
    collapsed = {}
    request++
    selected = undefined
    documents = []
    special = []
    warnings = []
    failure = undefined
    busy = false
    dirty = false
    changed.Fire()
    if (visible) refresh()
  })
  server.OnEvent("rpc.workplace.changed").Connect(event => {
    if (!visible) return
    const directory = app.Route().directory || ctx.GetService("Composer").Directory()
    if (event.directory && event.directory !== directory) return
    const data = protocol.object(event.data) ? event.data : {}
    const parsed = protocol.strings(data.paths ?? (protocol.object(data.data) ? data.data.paths : undefined), "paths")
    const paths = parsed.ok ? parsed.value : []
    if (!failure && !busy && selected && paths.length && !paths.includes(selected.path) && !paths.includes(selected.parent) &&
      (selected.task || selected.special || !paths.some(path => path.startsWith(`${selected?.directory}/tasks/`)))) return
    refresh()
  })
  server.Connected.Connect(connected => {
    if (connected && visible) refresh()
  })
  ctx.AddCommand({
    id: "open", title: "Workplace: Browse plans", slash: { name: "workplace" },
    run: () => {
      const alreadyOpen = visible
      layout.OpenPanel("main")
      if (alreadyOpen && !busy) refresh()
    },
  })
  ctx.AddPanel({
    id: "main", title: "Workplace", icon: "house", width: 410,
    onFocus: () => {
      if (visible) return
      visible = true
      refresh()
    },
    onClose: props => {
      cancelSearch()
      visible = false
      expanded = false
      dismissed.delete(props.sessionId)
    },
    render: (view, props) => {
      if (!visible) {
        visible = true
        refresh()
      }
      try {
        return draw(view, props)
      } catch (err) {
        return problem(view, selected?.path, protocol.message(err))
      }
    },
  })

  function problem(view: View, path: string | undefined, message: string) {
    return ui.col({ pad: 16, gap: 12, h: "full", scrollY: true }, [
      ui.text(path ? "There has been a problem with opening this file." : "There has been a problem loading Workplace.", {
        size: 16, weight: "bold", wrap: true,
      }),
      ...(path ? [ui.text(path, { color: "text-weak", size: 12, wrap: true })] : []),
      ui.code({ content: message, wrap: true, maxLines: 18 }),
      ui.row({ gap: 8 }, [
        ui.button({ text: "Retry", disabled: busy, onPress: view.Handler(() => load(path)) }),
        ...(path ? [ui.button({ text: "Workplace", disabled: busy, onPress: view.Handler(() => load()) })] : []),
      ]),
    ])
  }

  function draw(view: View, props: PanelProps) {
    return view.Memo("workplace", `${props.sessionId}:${props.height}:${changed.Version()}:${browser.Generation()}`, () => {
      if (failure) return problem(view, failure.path, failure.message)
      const doc = selected
      const headerSize = 16
      const titleRow = { h: 32, shrink: false, align: "center" as const, grow: 1 }
      const content = []
      let controls
      function statusOf(item: Summary) {
        return item.done ? "Done"
          : /^(in[ -]progress|active|started)$/i.test(item.state) ? "In Progress"
          : /^(open|todo|to do)$/i.test(item.state) ? "Todo"
          : /^blocked$/i.test(item.state) ? "Blocked" : item.state || "Unset"
      }
      function symbol(status: string) {
        const statusColor = status === "Done" ? "#818cf8" : status === "In Progress" ? "#eab308"
          : status === "Blocked" ? "#ef5350" : "icon-base"
        return ui.row({
          w: 14, h: 14, radius: 7, border: statusColor, borderWidth: 2, align: "center", justify: "center",
        }, [ui.col({ w: 6, h: 6, radius: 3, fill: statusColor }, [])])
      }
      if (doc) {
        const total = doc.steps.length
        const completed = doc.steps.filter(step => step.done).length
        const progress = total ? `${completed} of ${total} steps complete` : "No checklist steps"
        const percentage = total ? Math.round(completed * 100 / total) : undefined
        const status = statusOf(doc)
        const parent = doc.task ? doc.parentTitle : undefined
        controls = ui.row({ align: "center", gap: 5, wrap: true, shrink: false }, [
            ui.row({ ...titleRow, gap: 4, minW: 180 }, [
              ui.row({
                role: "button", label: "Workplace", focusable: true, cursor: "pointer",
                hover: "surface-hover", radius: 4, disabled: busy,
                onPress: view.Handler(() => load()),
              }, [ui.text("Workplace", { size: headerSize })]),
              ui.text("/", { size: headerSize, color: "text-weak" }),
              ...(parent ? [
                ui.row({
                  role: "button", label: parent, focusable: true, cursor: "pointer",
                  maxW: 160, minW: 0, shrink: true, hover: "surface-hover", radius: 4, disabled: busy,
                  onPress: view.Handler(() => load(doc.parent)),
                }, [ui.text(parent, { size: headerSize, minW: 0, shrink: true, truncate: true, help: parent })]),
                ui.text("/", { size: headerSize, color: "text-weak" }),
              ] : []),
              ui.text(doc.title, { size: headerSize, grow: 1, minW: 0, truncate: true, help: doc.title }),
            ]),
            ...doc.special || doc.task ? [] : [ui.row({ align: "center", gap: 5 }, [
              symbol(status),
              ui.text(status, { size: 13, help: `Status: ${doc.state || "Unset"}` }),
              ui.col({ w: 4 }, []),
              ...(percentage === undefined ? [] : [ui.progressCircle({
                percentage, size: 18, strokeWidth: 3, label: progress, help: progress,
                progress: completed === total ? "status-success" : "#818cf8",
              })]),
              ui.text(percentage === undefined ? "No steps" : `${percentage}% steps`, { size: 13, help: progress }),
            ])],
        ])
        const filePath = ui.row({
          role: "button", focusable: true, cursor: "pointer", hover: "surface-hover", radius: 4,
          label: `Open ${doc.path} in a new OpenCode tab`, help: doc.absolutePath,
          onPress: view.Handler(() => {
            workspace.OpenFile(props.sessionId, doc.absolutePath, { preview: false })
          }),
        }, [
          ui.text(doc.path, { size: 12, color: "text-weak", grow: 1, minW: 0, wrap: true }),
        ])
        controls = ui.col({ gap: 12, shrink: false }, [
          ui.col({ px: 16, gap: 5 }, [controls, doc.special || doc.task ? filePath : ui.row({ align: "center", gap: 6 }, [
            ui.col({ grow: 1, minW: 0 }, [filePath]),
            ui.button({
              key: "plan-sessions", text: searching ? "Cancel search" : "…", size: "small", cursor: "pointer",
              label: searching ? "Cancel search" : "Plan sessions", help: "Find sessions that read or edited this plan or its tasks",
              onPress: view.Handler(() => {
                if (!searching) return task.spawn(() => showSessions(doc))
                cancelSearch()
                changed.Fire()
              }),
            }),
          ])]),
          ui.divider({ w: "full", color: "border-base", opacity: 0.5 }),
        ])
      } else {
        controls = ui.row({ gap: 8, align: "center", wrap: true, shrink: false }, [
          ui.row(titleRow, [ui.text("Workplace", { size: headerSize })]),
          ...special.map(path => {
            const name = path.slice(directory.length + 1)
            return ui.button({
              icon: `file:${name}`, text: name.replace(/\.md$/i, ""), size: "small", disabled: busy,
              onPress: view.Handler(() => load(path)),
            })
          }),
          ui.iconButton({ icon: "refresh", label: "Refresh", size: "small", disabled: busy, onPress: view.Handler(refresh) }),
        ])
      }
      function row(item: Summary | Document) {
        const tasks = "tasks" in item && item.tasks.length ? item.tasks : undefined
        const units = item.task ? [] : tasks ?? item.steps
        const completed = units.filter(unit => unit.done).length
        const progress = `${completed} of ${units.length} ${tasks ? "tasks" : "steps"} complete`
        return ui.row({
          key: item.path, gap: 8, py: item.task ? 10 : 7, px: item.task ? 6 : 8, align: "center", radius: 6,
          role: "button", label: item.title, focusable: true, disabled: busy,
          cursor: "pointer", hover: "surface-hover",
          onPress: view.Handler(() => { task.spawn(async () => { await load(item.path) }) }),
        }, [
          ...(item.task ? [symbol(statusOf(item))] : []),
          ui.text(item.title, {
            size: 14, grow: 1, minW: 0, wrap: true, maxLines: 2,
            help: item.task ? `${item.title} · ${statusOf(item)} · ${item.path.split("/").pop()}` : `${item.title} · ${item.path}`,
          }),
          ...(units.length ? [
            ui.progressCircle({
              percentage: Math.round(completed * 100 / units.length), size: 14, strokeWidth: 2,
              label: progress, help: progress, progress: completed === units.length ? "status-success" : "#818cf8",
            }),
            ui.text(`${completed}/${units.length} ${tasks ? "tasks" : "steps"}`, { size: 12, color: "text-weak", shrink: false, help: progress }),
          ] : []),
        ])
      }
      function groups(items: Document[]) {
        const order = ["In Progress", "Todo", "Blocked"]
        for (const item of items) {
          const status = statusOf(item)
          if (status !== "Done" && !order.includes(status)) order.push(status)
        }
        order.push("Done")
        return order.flatMap(status => {
          const members = items.filter(item => statusOf(item) === status)
          if (!members.length) return []
          const key = `plans:${status}`
          const closed = collapsed[key]
          return [ui.col({ key, gap: 4 }, [
            ui.row({
              role: "button", label: `${closed ? "Expand" : "Collapse"} ${status} (${members.length})`,
              focusable: true, cursor: "pointer", hover: "surface-hover", radius: 6,
              align: "center", gap: 8, py: 5, pr: 8,
              onPress: view.Handler(() => {
                collapsed[key] = !collapsed[key]
                changed.Fire()
              }),
            }, [
              symbol(status),
              ui.text(status, { size: 13, weight: "bold", grow: 1, minW: 0, wrap: true }),
              ui.text(String(members.length), { size: 12, color: "text-weak" }),
              ui.icon(closed ? "chevron-right" : "chevron-down", { size: 14, color: "text-weak" }),
            ]),
            ...(closed ? [] : [ui.row({ pl: 7, gap: 8, align: "stretch" }, [
              ui.divider({ vertical: true, color: "border-base", opacity: 0.5 }),
              ui.col({ grow: 1, minW: 0, gap: 2 }, members.map(row)),
            ])]),
          ])]
        })
      }
      const issues = protocol.warningGroups(warnings, doc ? [doc] : documents)
      if (issues.length && !dismissed.has(props.sessionId)) {
        const summary = issues.map(group => group.summary).join(" · ")
        const prompt = details ? protocol.migrationPrompt(issues) : undefined
        const close = view.Handler(() => {
          details = false
          dismissed.add(props.sessionId)
          changed.Fire()
        })
        content.push(ui.col({ px: doc ? 16 : 0 }, [
          ui.col({ pad: 10, gap: 8, border: "border-base", borderWidth: 1, radius: 8 }, [
            ui.row({ align: "center", gap: 8 }, [
              ui.row({
                grow: 1, minW: 0, gap: 8, align: "center", cursor: "pointer", focusable: true,
                role: "button", label: `${details ? "Collapse" : "Expand"} warnings`, hover: "surface-hover", radius: 4,
                onPress: view.Handler(() => { details = !details; changed.Fire() }),
              }, [
                ui.text("⚠", { color: "status-warning", size: 16 }),
                ui.text(summary, { size: 13, weight: "semibold", grow: 1, minW: 0, wrap: true }),
                ui.icon(details ? "chevron-down" : "chevron-right", { size: 14, color: "text-weak" }),
              ]),
              ui.iconButton({
                icon: "close", size: "small", color: "text-weak", cursor: "pointer",
                label: "Close warnings", help: "Dismiss until you reopen Workplace", onPress: close,
              }),
            ]),
            ...(details ? issues.map(group => ui.col({ gap: 6 }, [
              ui.text(group.description, { size: 13, wrap: true }),
              ui.code({ content: group.lines.join("\n"), wrap: true, maxLines: 12 }),
            ])) : []),
            ...(prompt ? [ui.row({}, [ui.button({
              text: "Draft migration", size: "small", help: "Review the suggested fixes in a new session",
              onPress: view.Handler(() => {
                const route = app.Route()
                const directory = route.directory || ctx.GetService("Composer").Directory()
                if (directory) layout.OpenDraft({ directory, serverKey: route.server, prompt })
              }),
            })])] : []),
          ]),
        ]))
      }
      if (doc) {
        if (doc.pullRequests.length) {
          const canOpen = browser.Get()?.canOpen(props.sessionId) ?? false
          content.push(ui.col({ px: 16, gap: 4 }, [
            ui.text("Pull requests", { size: 13, weight: "medium", color: "text-weak" }),
            ...doc.pullRequests.map(url => {
              const [, , , owner, repo, , number] = url.split("/")
              const title = doc.pullRequestTitles[url] ?? `${owner}/${repo}`
              return ui.row({ align: "center", gap: 4 }, [
                ui.row({
                  key: url, role: "button", focusable: true, disabled: !canOpen,
                  cursor: canOpen ? "pointer" : undefined, hover: canOpen ? "surface-hover" : undefined,
                  label: `Open ${owner}/${repo} #${number} in OpenCode: ${title}`,
                  help: canOpen ? url : "OpenCode browser unavailable in this session",
                  grow: 1, minW: 0, align: "center", radius: 6, gap: 8, py: 6, px: 4,
                  onPress: view.Handler(() => browser.Get()?.open(props.sessionId, url)),
                }, [
                  ui.icon("branch", { size: 15, color: "#818cf8" }),
                  ui.text(title, { size: 14, grow: 1, minW: 0, truncate: true, help: title }),
                  ui.text(`#${number}`, { size: 13, color: "text-weak", shrink: false, pr: 4 }),
                ]),
                ui.iconButton({
                  icon: "arrow-up-right", size: "small", color: "text-weak", cursor: "pointer",
                  label: `Open ${owner}/${repo} #${number} in default browser`,
                  help: "Open in default browser",
                  onPress: view.Handler(() => ctx.GetService("System").OpenExternal(url)),
                }),
              ])
            }),
          ]))
          if (doc.body || doc.tasks.length) content.push(ui.divider({ w: "full", color: "border-base", opacity: 0.5 }))
        }
        if (doc.body) {
          const root = doc.absolutePath.slice(0, -doc.path.length)
          const resolve = (href: string) => {
            if (/^https?:\/\/[^\s]+$/i.test(href)) return href
            if (!href || /^[\/#]/.test(href) || /[:\\\x00-\x1f]/.test(href)) return
            const parts = doc.path.split("/").slice(0, -1)
            for (const part of href.split("#")[0].split("/")) {
              if (part === "..") {
                if (!parts.length) return
                parts.pop()
              } else if (part && part !== ".") parts.push(part)
            }
            return root + parts.join("/")
          }
          const planLink = (target?: string) => {
            const prefix = `${doc.directory}/`
            if (!target?.startsWith(root + prefix)) return
            const relative = target.slice(root.length + prefix.length).split("?")[0]
            let path: string
            try {
              path = decodeURIComponent(relative)
            } catch {
              path = relative
            }
            if (protocol.planPath.test(path) && !/[\\:\x00-\x1f]/.test(path)) return prefix + path
          }
          const body = view.Memo("workplace-body", `${props.sessionId}:${documentVersion}`, () => doc.blocks ? markdown({
            blocks: doc.blocks, components, resolve,
            afterLink: href => planLink(resolve(href))
              ? { text: "\u00a0✎", href: `editor:${href}`, color: "text-weak" }
              : undefined,
            onLink: href => {
              const editor = href.startsWith("editor:")
              const target = resolve(editor ? href.slice(7) : href)
              if (!target) return
              const plan = planLink(target)
              if (editor) {
                if (plan) workspace.OpenFile(props.sessionId, root + plan, { preview: false })
              } else if (plan) task.spawn(async () => { await load(plan) })
              else if (/^https?:\/\//i.test(target)) ctx.GetService("System").OpenExternal(target)
              else workspace.OpenFile(props.sessionId, target, { preview: true })
            },
          }) : ui.markdown({ source: doc.body, px: 16 }))
          if (doc.tasks.length) {
            const headerAndSpacing = 190
            const maxH = expanded ? undefined : Math.max(84, props.height - headerAndSpacing - 100)
            content.push(ui.col({ key: doc.path, layout: true, maxH, clip: true, shrink: false }, [body]))
            const line = () => ui.divider({ grow: 1, color: "border-base", opacity: 0.5 })
            content.push(ui.row({ key: `${doc.path}:toggle`, layout: true, align: "center", gap: 8 }, [
              line(),
              ui.button({
                text: expanded ? "Collapse" : "Expand", size: "small", cursor: "pointer", shrink: false,
                help: expanded ? "Show a shorter preview" : "Show the full plan",
                onPress: view.Handler(() => { expanded = !expanded; changed.Fire() }),
              }),
              line(),
            ]))
          } else content.push(body)
        }
        if (doc.tasks.length) {
          content.push(ui.col({ key: `${doc.path}:tasks`, layout: true, px: 16, gap: 12, shrink: false }, [
            ui.row({ w: "full", mt: 6, align: "center", justify: "between" }, [
              ui.text("Tasks", { size: 15, weight: "bold", color: "text-strong" }),
              ui.text(`${doc.tasks.filter(task => task.done).length}/${doc.tasks.length}`, { size: 15, weight: "bold", color: "text-strong" }),
            ]),
            ui.col({}, doc.tasks.map(row)),
          ]))
        }
      } else {
        content.push(ui.text(`Plans · ${documents.length}`, { size: 13, color: "text-weak" }))
        if (!documents.length && !busy) content.push(ui.text(`No readable Markdown files in ${directory}/plans.`))
        content.push(...groups(documents))
      }
      return ui.col({ h: "full", py: 16, px: doc ? 0 : 16, gap: doc ? 12 : 16 }, [
        controls,
        ui.col({ grow: 1, scrollY: true, gap: 12 }, content),
      ])
    })
  }
})
