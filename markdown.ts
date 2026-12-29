import ui, { type RichProps, type RichSegment } from "@opencode/ui"
import type { Block, Span } from "./protocol.ts"

type Component<T, P = {}> = (props: { content: T; depth: number; index: number } & P) => WorkplaceNode
type TextProps = { spans: Span[]; level: number; checked?: boolean; props: RichProps }

export type MarkdownComponents = {
  document: Component<WorkplaceNode[]>
  heading: Component<RichSegment[], TextProps>
  paragraph: Component<RichSegment[], TextProps>
  span: (props: { content: string; span: Span; checked?: boolean }) => RichSegment
  image: Component<string, { src: string; href?: string }>
  code: Component<string, { language: string }>
  mermaid: Component<string>
  rule: Component<null>
  quote: Component<WorkplaceNode[]>
  list: Component<WorkplaceNode[]>
  listItem: Component<WorkplaceNode[], { marker: string }>
  task: Component<WorkplaceNode[], { checked: boolean }>
  table: Component<WorkplaceNode[]>
  row: Component<WorkplaceNode[], { header: boolean }>
  cell: Component<RichSegment[], TextProps & { header: boolean; column: number }>
}

const headingSizes = [14, 21, 18, 16, 15, 14, 13]

export function estimatedHeight(blocks: Block[], width: number, gap = 10): number {
  function lines(text: string, available: number, size: number) {
    const columns = Math.max(1, Math.floor(available / (size * 0.52)))
    return text.split("\n").reduce((n, line) => {
      const cells = line.replace(/[\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff01-\uff60]/g, "  ").length
      return n + Math.max(1, Math.ceil(cells / columns))
    }, 0)
  }
  return blocks.reduce((height, block, index) => {
    if (index) height += gap
    switch (block.kind) {
      case "text": {
        const size = headingSizes[block.heading]
        const text = block.spans.filter(s => !s.image).map(s => s.text).join("")
        const images = block.spans.filter(s => s.image).length
        const lineHeight = block.heading ? size + 6 : 21
        return height + (block.heading && index ? 8 : 0) + images * 180 +
          (text ? lines(text, width, size) * lineHeight : 0)
      }
      case "rule": return height + 1
      case "code": return height + 24 + lines(block.content, width - 24, 14) * 21
      case "table": return height + block.rows.reduce((sum, row) => sum + 12 + 21 * Math.max(1,
        ...row.map(cell => lines(cell.map(s => s.text).join(""), width / row.length - 10, 13))), 0)
      case "quote": return height + estimatedHeight(block.children, width - 11, 8)
      case "list": return height + estimatedHeight(block.children, width, 6)
      case "item": return height + estimatedHeight(block.children, width - 21, 6)
    }
  }, 0)
}

export const defaults: MarkdownComponents = {
  document: ({ content }) => ui.col({ gap: 10, minW: 0 }, content),
  heading: ({ content, props, index, level }) => {
    const size = headingSizes[level]
    return ui.rich(content, {
      ...props, role: "heading", size, lineHeight: size + 6, weight: "bold",
      color: "text-strong", mt: index === 0 ? 0 : 8,
    })
  },
  paragraph: ({ content, props }) => ui.rich(content, props),
  span: ({ content, span, checked }) => ({
    text: content, bold: span.bold, italic: span.italic, mono: span.mono,
    strike: checked || span.strike, href: span.href, underline: !!span.href,
    color: checked ? "text-weak" : span.href || span.mono ? "text-strong" : undefined,
  }),
  image: ({ content, src }) => ui.image({ src, label: content, w: "full", h: 180, preview: true }, ui.text(content, { wrap: true })),
  code: ({ content, language }) => ui.code({ content, language, wrap: true }),
  mermaid: ({ content }) => {
    const fence = (content.match(/`+/g) ?? []).reduce((s, run) => run.length >= s.length ? run + "`" : s, "```")
    return ui.markdown({ source: `${fence}mermaid\n${content}\n${fence}` })
  },
  rule: () => ui.divider({ w: "full", color: "border-base" }),
  quote: ({ content }) => ui.row({ align: "stretch", gap: 10 }, [
    ui.divider({ vertical: true, color: "border-base" }),
    ui.col({ minW: 0, grow: 1, gap: 8 }, content),
  ]),
  list: ({ content }) => ui.col({ role: "list", gap: 6 }, content),
  listItem: ({ content, marker }) => ui.row({ role: "listitem", align: "start", gap: 7 }, [
    ui.text(marker, { minW: 14, size: 14, color: "text-weak", mt: 2, shrink: false }),
    ui.col({ minW: 0, grow: 1, gap: 6 }, content),
  ]),
  task: props => defaults.listItem({ ...props, marker: props.checked ? "☑" : "☐" }),
  table: ({ content }) => ui.col({ gap: 0 }, content),
  row: ({ content }) => ui.col({}, [
    ui.row({ gap: 10, py: 6, align: "start" }, content),
    ui.divider({ w: "full", color: "border-base", opacity: 0.6 }),
  ]),
  cell: ({ content, header, props }) => ui.rich(content, {
    ...props, w: 0, grow: 1, size: 13, weight: header ? "semibold" : "regular",
  }),
}

export function markdown({ blocks, components, onLink, resolve, afterLink }: {
  blocks: Block[]
  components?: Partial<MarkdownComponents>
  onLink: (href: string) => void
  resolve: (href: string) => string | undefined
  afterLink?: (href: string) => RichSegment | undefined
}) {
  const render = { ...defaults, ...components }
  const text: RichProps = {
    wrap: true, selectable: true, minW: 0, size: 14, lineHeight: 21,
    onLink: ({ href }) => onLink(href),
  }
  function children(blocks: Block[], depth: number, checked?: boolean): WorkplaceNode[] {
    return blocks.map((block, index) => {
      const at = { depth, index }
      function segments(spans: Span[]) {
        const items: RichSegment[] = []
        for (const [i, span] of spans.entries()) {
          items.push(render.span({ content: span.text, span, checked }))
          if (span.href && span.href !== spans[i + 1]?.href) {
            const extra = afterLink?.(span.href)
            if (extra) items.push(extra)
          }
        }
        return items
      }
      switch (block.kind) {
        case "text": {
          const level = block.heading
          const component = level ? render.heading : render.paragraph
          const nodes: WorkplaceNode[] = []
          let spans: Span[] = []
          function flush() {
            if (spans.length) nodes.push(component({ ...at, level, checked, spans, content: segments(spans), props: text }))
            spans = []
          }
          for (const span of block.spans) {
            const src = span.image && resolve(span.image)
            if (!src) spans.push(span)
            else {
              flush()
              nodes.push(render.image({ ...at, content: span.text, src, href: span.href }))
            }
          }
          flush()
          return nodes.length === 1 ? nodes[0] : ui.col({ gap: 6 }, nodes)
        }
        case "code": return block.language.toLowerCase() === "mermaid"
          ? render.mermaid({ ...at, content: block.content })
          : render.code({ ...at, language: block.language, content: block.content })
        case "rule": return render.rule({ ...at, content: null })
        case "quote": case "list": return render[block.kind]({ ...at, content: children(block.children, depth + 1, checked) })
        case "item": return typeof block.marker === "boolean"
          ? render.task({ ...at, checked: block.marker, content: children(block.children, depth + 1, block.marker) })
          : render.listItem({ ...at, marker: block.marker, content: children(block.children, depth + 1) })
        case "table": return render.table({ ...at, content: block.rows.map((row, i) => {
          const header = i === 0
          return render.row({ depth: depth + 1, index: i, header, content: row.map((spans, column) => {
            const align = block.align[column]
            const textAlign = align === "right" ? "end" : align === "center" ? "center" : "start"
            return render.cell({
              depth: depth + 2, index: i, column, header, spans, level: 0, checked,
              content: segments(spans), props: { ...text, textAlign },
            })
          }) })
        }) })
      }
    })
  }
  return render.document({ depth: 0, index: 0, content: children(blocks, 0) })
}
