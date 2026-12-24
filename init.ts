import plugin from "@opencode/plugin"
import ui from "@opencode/ui"
import type { Document, OpenDocument, Summary } from "./documents.ts"
import { decodeList, decodeOpen } from "./validation.ts"

export default plugin.defineWindow(ctx => {
  const layout = ctx.GetService("Layout")
  const app = ctx.GetService("App")
  const server = ctx.GetService("Server")
  const workspace = ctx.GetService("Workspace")
  const changed = ctx.CreateSignal()
  let documents: Document[] = []
  let special: string[] = []
  let warnings: string[] = []
  let selected: OpenDocument | undefined
  let busy = false
  let failure: { path?: string; message: string } | undefined
  let request = 0
  let visible = false
  let dirty = false
  let collapsed: Record<string, boolean> = {}

  async function load(path?: string) {
    const route = app.Route()
    const id = ++request
    busy = true
    failure = undefined
    changed.Fire()
    try {
      const directory = route.directory || ctx.GetService("Composer").Directory()
      if (!directory) throw new Error("Open a project to view Workplace.")
      const method = path ? "open" : "list"
      const input = path ? { path } : {}
      const options = { directory, server: route.server }
      let res = await server.RpcAsync("workplace", method, input, options)
      const unavailable = () => !res.ok && (res.json?.type === "rpc.unavailable" || res.error === "RPC is unavailable: workplace")
      if (id === request && unavailable()) {
        const plugins = await server.RequestAsync("GET", "/api/plugin", undefined, options)
        for (const delay of [0.1, 0.25, 0.5, 1, 2]) {
          if (id !== request) return
          await task.wait(delay)
          if (id !== request) return
          res = await server.RpcAsync("workplace", method, input, options)
          if (!unavailable()) break
        }
        if (unavailable()) {
          const entries = plugins.json?.data
          const status = Array.isArray(entries)
            ? entries.find(item => item.id === "workplace")?.state?.status ?? "not listed"
            : "unknown"
          throw new Error(`Workplace RPC unavailable (${method}).\nDirectory: ${directory}\nServer plugin: ${status}`)
        }
      }
      if (id !== request) return
      if (!res.ok) throw new Error(res.json?.message || res.error || "Could not load Workplace.")
      if (path) {
        selected = decodeOpen(res.json?.output, path)
        warnings = selected.warnings
      } else {
        const data = decodeList(res.json?.output)
        selected = undefined
        documents = data.documents
        special = data.special
        warnings = data.warnings
      }
    } catch (err) {
      if (id === request) failure = { path, message: err instanceof Error ? err.message : String(err) }
    } finally {
      if (id === request) {
        busy = false
        changed.Fire()
        if (dirty && visible) refresh()
      }
    }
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
    const paths = event.data?.paths ?? event.data?.data?.paths
    if (!failure && !busy && selected && paths?.length && !paths.includes(selected.path) && !paths.includes(selected.parent) &&
      (selected.task || selected.special || !paths.some(path => path.startsWith(".workplace/tasks/")))) return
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
    onClose: () => { visible = false },
    render: (view, props) => {
      if (!visible) {
        visible = true
        refresh()
      }
      try {
        return draw(view, props)
      } catch (err) {
        return problem(view, selected?.path, err instanceof Error ? err.message : String(err))
      }
    },
  })

  function problem(view, path: string | undefined, message: string) {
    return ui.col({ pad: 16, gap: 12, h: "full", scrollY: true }, [
      ui.text(path ? "There has been a problem with opening this file." : "There has been a problem loading Workplace.", {
        size: 16, bold: true, wrap: true,
      }),
      ...(path ? [ui.text(path, { color: "text-weak", size: 12, wrap: true })] : []),
      ui.code({ content: message, wrap: true, maxLines: 18 }),
      ui.row({ gap: 8 }, [
        ui.button({ text: "Retry", disabled: busy, onPress: view.Handler(() => load(path)) }),
        ...(path ? [ui.button({ text: "Workplace", disabled: busy, onPress: view.Handler(() => load()) })] : []),
      ]),
    ])
  }

  function draw(view, props) {
    return view.Memo("workplace", `${props.sessionId}:${changed.Version()}`, () => {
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
                hover: "surface-base-hover", radius: 4, disabled: busy,
                onPress: view.Handler(() => load()),
              }, [ui.text("Workplace", { size: headerSize })]),
              ui.text("/", { size: headerSize, color: "text-weak" }),
              ...(parent ? [
                ui.row({
                  role: "button", label: parent, focusable: true, cursor: "pointer",
                  maxW: 160, minW: 0, shrink: true, hover: "surface-base-hover", radius: 4, disabled: busy,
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
          role: "button", focusable: true, cursor: "pointer", hover: "surface-base-hover", radius: 4,
          label: `Open ${doc.path} in a new OpenCode tab`, help: doc.absolutePath,
          onPress: view.Handler(() => {
            workspace.OpenFile(props.sessionId, doc.absolutePath ?? doc.path, { preview: false })
          }),
        }, [
          ui.text(doc.path, { size: 12, color: "text-weak", grow: 1, minW: 0, wrap: true }),
        ])
        controls = ui.col({ gap: 12, shrink: false }, [
          ui.col({ px: 16, gap: 5 }, [controls, filePath]),
          ui.divider({ w: "full", color: "border-base", opacity: 0.5 }),
        ])
      } else {
        controls = ui.row({ gap: 8, align: "center", wrap: true, shrink: false }, [
          ui.row(titleRow, [ui.text("Workplace", { size: headerSize })]),
          ...special.map(path => {
            const name = path.slice(".workplace/".length)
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
          cursor: "pointer", hover: "surface-base-hover",
          onPress: view.Handler(() => { task.spawn(async () => { await load(item.path) }) }),
        }, [
          ...(item.task ? [symbol(statusOf(item))] : []),
          ui.text(item.title, {
            size: 14, grow: 1, minW: 0, wrap: !item.task, truncate: item.task,
            help: item.task ? `${item.title} · ${statusOf(item)} · ${item.path.split("/").pop()}` : item.path,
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
              focusable: true, cursor: "pointer", hover: "surface-base-hover", radius: 6,
              align: "center", gap: 8, py: 5, pr: 8,
              onPress: view.Handler(() => {
                collapsed[key] = !collapsed[key]
                changed.Fire()
              }),
            }, [
              symbol(status),
              ui.text(status, { size: 13, bold: true, grow: 1, minW: 0, wrap: true }),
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
      if (warnings.length) {
        const heading = doc?.task ? "Parent plan unavailable" : "Incomplete results · Counts may be partial"
        content.push(ui.text([heading, ...warnings].join("\n"), {
          color: "status-warning", size: 13, wrap: true, px: doc ? 16 : 0,
        }))
      }
      if (doc) {
        if (doc.body) content.push(ui.markdown({ source: doc.body, px: 16 }))
        if (doc.tasks.length) {
          if (doc.body) content.push(ui.divider({ w: "full", color: "border-base", opacity: 0.5 }))
          content.push(ui.col({ px: 16, gap: 12 }, [
            ui.row({ w: "full", mt: 6, align: "center", justify: "between" }, [
              ui.text("Tasks", { size: 15, bold: true, color: "text-strong" }),
              ui.text(`${doc.tasks.filter(task => task.done).length}/${doc.tasks.length}`, { size: 15, bold: true, color: "text-strong" }),
            ]),
            ui.col({ gap: 0 }, doc.tasks.map(row)),
          ]))
        }
      } else {
        content.push(ui.text(`Plans · ${documents.length}`, { size: 13, color: "text-weak" }))
        if (!documents.length && !busy && !warnings.length) content.push(ui.text("No *_PLAN.md files in .workplace/plans."))
        content.push(...groups(documents))
      }
      return ui.col({ h: "full", py: 16, px: doc ? 0 : 16, gap: doc ? 12 : 16 }, [
        controls,
        ui.col({ grow: 1, scrollY: true, gap: 12 }, content),
      ])
    })
  }
})
