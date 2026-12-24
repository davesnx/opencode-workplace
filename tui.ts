import { Plugin } from "@opencode/plugin/tui"
import { decodeList, decodeOpen } from "./validation.ts"

export default Plugin.define({
  id: "workplace",
  setup(ctx) {
    const { dialog, toast } = ctx.ui
    async function browse() {
      const location = ctx.location ?? ctx.data.location.default()
      async function call(method: "list" | "open", input: Record<string, string>): Promise<unknown> {
        for (const delay of [0, 100, 250, 500, 1000, 2000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay))
          try {
            const result = await ctx.client.rpc.call({ rpcID: "workplace", method, input, location })
            return result.output
          } catch (error) {
            if (delay === 2000 || !(error instanceof Error && error.message.includes("RPC is unavailable: workplace"))) throw error
          }
        }
      }
      async function read(path: string) {
        try {
          return decodeOpen(await call("open", { path }), path)
        } catch (error) {
          await dialog.alert({
            title: "There has been a problem with opening this file.",
            message: `${path}\n\n${error instanceof Error ? error.message : String(error)}`,
          })
        }
      }
      function failed(error: unknown) {
        toast.show({ variant: "error", title: "Workplace", message: error instanceof Error ? error.message : "Could not load Workplace." })
      }
      async function warn(warnings: string[] = []) {
        if (warnings.length) await dialog.alert({ title: "Incomplete results · Counts may be partial", message: warnings.join("\n") })
      }
      try {
        while (true) {
          const { documents, special, warnings } = decodeList(await call("list", {}))
          await warn(warnings)
          if (!documents.length && !special.length) {
            if (warnings?.length) return
            return dialog.alert({ title: "Workplace", message: "No plans or project notes in .workplace." })
          }
          const path = await dialog.select({
            title: "Workplace",
            options: [
              ...special.map(path => ({ category: "Project notes", title: path.slice(".workplace/".length).replace(/\.md$/i, ""), value: path })),
              ...documents.map(doc => ({
                category: "Plans",
                title: doc.title,
                description: [doc.state, doc.tasks.length ? `${doc.tasks.filter(t => t.done).length}/${doc.tasks.length} tasks` : "",
                  doc.path.split("/").pop()].filter(Boolean).join(" · "),
                value: doc.path,
              })),
            ],
          })
          if (!path) return
          while (true) {
            const doc = await read(path)
            if (!doc) break
            await warn(doc.warnings)
            if (!doc.tasks.length) {
              await dialog.alert({ title: doc.title, message: doc.body })
              break
            }
            const selected = await dialog.select({
              title: doc.title,
              options: [
                { title: "Read document", description: path, value: path },
                ...doc.tasks.map(task => ({ category: "Tasks", title: task.title, description: task.state, value: task.path })),
              ],
            })
            if (!selected) break
            const item = selected === path ? doc : await read(selected)
            if (!item) continue
            if (item !== doc) await warn(item.warnings)
            await dialog.alert({ title: item.title, message: item.body })
          }
        }
      } catch (error) {
        failed(error)
      }
    }
    ctx.keymap.layer(() => ({
      mode: "global",
      commands: [{
        id: "workplace.open",
        title: "Browse plans",
        group: "Workplace",
        palette: true,
        slash: { name: "workplace" },
        run: browse,
      }],
    }))
  },
})
