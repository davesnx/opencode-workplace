import { Plugin } from "@opencode/plugin/tui"
import { fail, message, migrationPrompt, parseList, parseOpen, warningGroups, type OpenDocument, type Result } from "./protocol.ts"

export default Plugin.define({
  id: "workplace",
  setup(ctx) {
    const { dialog, toast } = ctx.ui
    function show(doc: OpenDocument) {
      const links = doc.pullRequests.map(url => {
        const title = doc.pullRequestTitles[url]
        return title ? `• ${title} #${url.split("/").pop()}\n  ${url}` : `• ${url}`
      })
      const message = [doc.warnings.join("\n"), links.join("\n"), doc.body].filter(Boolean).join("\n\n")
      return dialog.alert({ title: doc.title, message })
    }
    async function browse() {
      const location = ctx.location ?? ctx.data.location.default()
      async function call<T>(method: "list" | "open", input: Record<string, string>, parse: (value: unknown) => Result<T>): Promise<Result<T>> {
        for (const delay of [0, 100, 250, 500, 1000, 2000]) {
          if (delay) await new Promise(resolve => setTimeout(resolve, delay))
          try {
            const result = await ctx.client.rpc.call({ rpcID: "workplace", method, input, location })
            return parse(result.output)
          } catch (error) {
            if (!message(error).includes("RPC is unavailable: workplace")) return fail(message(error))
          }
        }
        return fail("RPC is unavailable: workplace")
      }
      async function read(path: string) {
        const result = await call("open", { path }, output => parseOpen(output, path))
        if (result.ok) return result.value
        await dialog.alert({
          title: "There has been a problem with opening this file.",
          message: `${path}\n\n${result.error}`,
        })
      }
      try {
        while (true) {
          const result = await call("list", {}, parseList)
          if (!result.ok) return toast.show({ variant: "error", title: "Workplace", message: result.error })
          const { directory, documents, special, warnings } = result.value
          const groups = warningGroups(warnings, documents)
          const count = groups.reduce((sum, group) => sum + group.lines.length, 0)
          if (!documents.length && !special.length && !count) {
            return dialog.alert({ title: "Workplace", message: `No plans or project notes in ${directory}.` })
          }
          const path = await dialog.select({
            title: "Workplace",
            options: [
              ...special.map(path => ({ category: "Project notes", title: path.slice(directory.length + 1).replace(/\.md$/i, ""), value: path })),
              ...documents.map(doc => ({
                category: "Plans",
                title: doc.title,
                description: [doc.state, doc.tasks.length ? `${doc.tasks.filter(t => t.done).length}/${doc.tasks.length} tasks` : "",
                  doc.path.split("/").pop()].filter(Boolean).join(" · "),
                value: doc.path,
              })),
              ...(count ? [{ title: `View warnings (${count})`, value: "warnings" }] : []),
            ],
          })
          if (!path) return
          if (path === "warnings") {
            const lines = groups.map(group => `${group.summary}\n${group.description}\n${group.lines.join("\n")}`)
            const prompt = migrationPrompt(groups)
            if (prompt) lines.push(`Suggested prompt:\n${prompt}`)
            await dialog.alert({ title: "Workplace warnings", message: lines.join("\n\n") })
            continue
          }
          while (true) {
            const doc = await read(path)
            if (!doc) break
            if (!doc.tasks.length) {
              await show(doc)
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
            await show(item)
          }
        }
      } catch (error) {
        toast.show({ variant: "error", title: "Workplace", message: message(error) })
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
