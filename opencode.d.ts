interface View {
  Memo<T>(key: string, version: string, render: () => T): T
  Handler(run: () => void): () => void
  Handler(run: (event: { entered?: boolean }) => void): (event: { entered?: boolean }) => void
}
interface PanelProps { sessionId: string; width: number; height: number }
interface WorkplacePanel {
  id: string
  title: string
  width: number
  icon: string
  onFocus(): void
  onClose(props: PanelProps): void
  render(view: View, props: PanelProps): WorkplaceNode
}
interface WorkplaceNode { readonly kind: string }
interface WorkplaceSignal<T> { Connect(callback: (value: T) => void): void }
interface WorkplaceRoute { directory?: string; server?: string }
interface WorkplaceResponse { ok: boolean; json?: unknown; error?: string }
interface WorkplaceServices {
  Menu: {
    OpenAsync(spec: { anchorKey: string; label: string; align: "end"; items: { id?: string; title: string; detail?: string; enabled?: boolean }[] }): Promise<string | null>
  }
  Tabs: { Open(spec: { sessionId: string; server?: string }): string | null }
  Contracts: {
    Use(id: "browser"): {
      Generation(): number
      Get(): { canOpen(session: string): boolean; open(session: string, url: string): void } | null
    }
  }
  System: { OpenExternal(url: string): void }
  Layout: {
    OpenPanel(id: string): void
    OpenDraft(spec: { directory: string; serverKey?: string; prompt: string }): void
  }
  Composer: { Directory(): string | undefined }
  App: { Route(): WorkplaceRoute; RouteChanged: WorkplaceSignal<void> }
  Workspace: { OpenFile(session: string, path: string, options: { preview: boolean }): void }
  Server: {
    Connected: WorkplaceSignal<boolean>
    OnEvent(name: string): WorkplaceSignal<{ directory?: string; data?: unknown }>
    RpcAsync(id: string, method: string, input: Record<string, string | undefined>, route: WorkplaceRoute): Promise<WorkplaceResponse>
    RequestAsync(method: string, path: string, body: undefined, route: WorkplaceRoute): Promise<WorkplaceResponse>
  }
}
declare const task: { spawn(run: () => Promise<void>): void; wait(seconds: number): Promise<unknown> }
declare module "@opencode/ui" {
  type Props = {
    key?: string; label?: string; help?: string; role?: "button" | "heading" | "list" | "listitem"; cursor?: "pointer"
    focusable?: boolean; disabled?: boolean; onPress?: () => void
    helpSide?: "top"; helpOpen?: boolean; onHover?: (event: { entered?: boolean }) => void
    w?: number | "full"; h?: number | "full"; minW?: number; maxW?: number; maxH?: number; clip?: boolean
    gap?: number; pad?: number; px?: number; py?: number; pl?: number; pr?: number; mt?: number
    align?: "start" | "center" | "stretch"; justify?: "center" | "between"
    grow?: number; shrink?: boolean; layout?: boolean; scrollY?: boolean; wrap?: boolean; truncate?: boolean
    fill?: string; border?: string; borderWidth?: number; radius?: number; hover?: "surface-hover"
    color?: string; size?: number | "small"; weight?: "bold" | "medium" | "regular" | "semibold"
    icon?: string; vertical?: boolean; opacity?: number; maxLines?: number
    strokeWidth?: number; progress?: string
  }
  type Layout = (props: Props, children: WorkplaceNode[]) => WorkplaceNode
  const ui: {
    row: Layout
    col: Layout
    text(text: string, props?: Props): WorkplaceNode
    rich(items: RichSegment[], props: RichProps): WorkplaceNode
    image(props: Props & { src: string; preview: boolean }, fallback: WorkplaceNode): WorkplaceNode
    icon(name: string, props?: Props): WorkplaceNode
    checkbox(props: Props & { text: string; checked: boolean; presentation: boolean }): WorkplaceNode
    code(props: Props & { content: string; language?: string }): WorkplaceNode
    markdown(props: Props & { source: string }): WorkplaceNode
    button(props: Props & { text: string; onPress: () => void }): WorkplaceNode
    iconButton(props: Props & { icon: string; onPress: () => void }): WorkplaceNode
    divider(props: Props): WorkplaceNode
    progressCircle(props: Props & { percentage: number }): WorkplaceNode
  }
  export type RichSegment = {
    text: string; href?: string; color?: string; bold?: boolean; mono?: boolean
    italic?: boolean; strike?: boolean; underline?: boolean
  }
  export type RichProps = Props & {
    lineHeight?: number; selectable?: boolean; textAlign?: "start" | "center" | "end"
    onLink?: (event: { href: string }) => void
  }
  export default ui
}
declare module "@opencode/plugin" {
  interface WindowContext {
    GetService<K extends keyof WorkplaceServices>(name: K): WorkplaceServices[K]
    CreateSignal(): { Fire(): void; Version(): number }
    AddPanel(panel: WorkplacePanel): void
    AddCommand(command: { id: string; title: string; slash: { name: string }; run(): void }): void
  }
  const plugin: { defineWindow(setup: (ctx: WindowContext) => void): unknown }
  export default plugin
  export interface Methods {
    list(): Promise<unknown>
    open(input: unknown): Promise<unknown>
  }
  export const Skill: {
    ID: { make(value: string): string }
    Name: { make(value: string): string }
    Info: { fields: { path: { make(value: string): string } } }
  }
  export interface WorkplaceTool {
    name: string
    description: string
    input: object
    execute(input: unknown, context: { sessionID: string }): Promise<{ content: string }>
  }
  interface ServerContext {
    options?: Record<string, unknown>
    skill: { transform(edit: (editor: { add(skill: { id: string; name: string; path: string; description: string; content: string }): void }) => void): Promise<unknown> }
    tool: { transform(edit: (editor: { add(tool: WorkplaceTool): void }) => void): Promise<unknown> }
    location: { directory: string; project?: { directory: string } }
    rpc: {
      register(spec: unknown, methods: Methods): Promise<{
        events: { emit(name: "changed", data: { paths: string[] }): Promise<unknown> }
      }>
    }
  }
  type Definition = { id: string; setup(ctx: ServerContext): Promise<() => void> }
  export const Plugin: { define(plugin: Definition): Definition }
}
declare module "@opencode/plugin/rpc" {
  export const Rpc: { define(spec: { id: string; methods: Record<string, object>; events: Record<string, object> }): unknown }
}
declare module "@opencode/plugin/tui" {
  type Option = { title: string; value: string; category?: string; description?: string }
  type Command = { id: string; title: string; group: string; palette: boolean; slash: { name: string }; run(): Promise<void> }
  interface Context {
    location?: object
    data: { location: { default(): object } }
    client: { rpc: { call(args: { rpcID: string; method: string; input: Record<string, string>; location: object }): Promise<{ output: unknown }> } }
    keymap: { layer(build: () => { mode: string; commands: Command[] }): void }
    ui: {
      dialog: {
        select(args: { title: string; options: Option[] }): Promise<string | undefined>
        alert(args: { title: string; message: string }): Promise<void>
      }
      toast: { show(args: { variant: "error"; title: string; message: string }): void }
    }
  }
  type Definition = { id: string; setup(ctx: Context): void }
  export const Plugin: { define(plugin: Definition): Definition }
}
