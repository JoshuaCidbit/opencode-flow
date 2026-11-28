import { existsSync, readdirSync, readFileSync, unlinkSync, watch } from "node:fs"
import { tmpdir } from "node:os"
import { Plugin } from "@opencode/plugin/tui"

import {
  onFeedback,
  type FeedbackPayload,
  type FeedbackVariant,
} from "./visibility.ts"

type ToastOptions = {
  readonly title?: string
  readonly message: string
  readonly variant?: FeedbackVariant
  readonly duration?: number
  readonly sessionID?: string
}

type KeymapCommandLike = {
  readonly id?: string
  readonly title?: string
  readonly description?: string
  readonly group?: string
  readonly palette?: true
  readonly slash?: {
    readonly name: string
    readonly aliases?: string[]
    readonly arguments?: true
  }
  readonly suggested?: boolean
  readonly run: (input?: string) => void | false | Promise<void>
}

export type TuiPluginContext = {
  readonly client?: {
    readonly session?: {
      readonly create?: (input?: Record<string, unknown>) => Promise<{ readonly id?: string; readonly data?: { readonly id?: string } }>
      readonly command?: (input: {
        readonly sessionID: string
        readonly name: string
        readonly text: string
      }) => Promise<unknown>
    }
  }
  readonly data?: {
    readonly listen?: (handler: (event: { details?: unknown }) => void) => () => void
    readonly session?: {
      readonly list?: () => readonly { readonly id?: string }[]
    }
  }
  readonly keymap?: {
    readonly layer?: (factory: () => { readonly commands?: readonly KeymapCommandLike[] }) => void
  }
  readonly ui?: {
    readonly toast?: {
      readonly show?: (options: ToastOptions) => void
    }
    readonly dialog?: {
      readonly alert?: (options: { readonly title: string; readonly message: string }) => Promise<void>
    }
    readonly router?: {
      readonly navigate?: (destination: { readonly type: "session"; readonly sessionID: string }) => void
      readonly current?: () => { readonly type?: string; readonly sessionID?: string }
    }
  }
}

export const FLOW_SUBCOMMANDS: ReadonlyArray<{
  readonly id: string
  readonly subcommand: string
  readonly title: string
  readonly description: string
  readonly promptTemplate: string
}> = [
  {
    id: "opencode-flow.start",
    subcommand: "start",
    title: "Flow: Start (iniciar pipeline)",
    description: "Inicia el flujo en fase 1 (o fase N) con slug opcional · Ej: /flow start 1 mi-feature",
    promptTemplate: "/flow start 1 ",
  },
  {
    id: "opencode-flow.status",
    subcommand: "status",
    title: "Flow: Status (estado actual · 0 tokens)",
    description: "Muestra fase actual, feature activa, gate pendiente y tema sin gastar tokens",
    promptTemplate: "/flow status",
  },
  {
    id: "opencode-flow.map",
    subcommand: "map",
    title: "Flow: Map (tabla de 10 fases · 0 tokens)",
    description: "Abre el mapa completo de las 10 fases, skills y artefactos gate en pantalla",
    promptTemplate: "/flow map",
  },
  {
    id: "opencode-flow.gate",
    subcommand: "gate",
    title: "Flow: Gate (aprobar checkpoint y avanzar)",
    description: "Aprueba un gate explícito (spec, tickets, plan, etc.) y avanza de fase",
    promptTemplate: "/flow gate ",
  },
  {
    id: "opencode-flow.next",
    subcommand: "next",
    title: "Flow: Next (siguiente fase)",
    description: "Avanza manualmente a la siguiente fase del pipeline",
    promptTemplate: "/flow next",
  },
  {
    id: "opencode-flow.back",
    subcommand: "back",
    title: "Flow: Back (retroceder fases)",
    description: "Retrocede N fases (por defecto 1) reabriendo el gate correspondiente",
    promptTemplate: "/flow back 1",
  },
  {
    id: "opencode-flow.rename",
    subcommand: "rename",
    title: "Flow: Rename (renombrar slug · 0 tokens)",
    description: "Renombra la feature activa y mueve su carpeta en .scratch/ sin gastar tokens",
    promptTemplate: "/flow rename ",
  },
  {
    id: "opencode-flow.resume",
    subcommand: "resume",
    title: "Flow: Resume (retomar sesión o .flow-feature)",
    description: "Reactiva un flujo pausado o deduce la fase desde .scratch/ y .flow-feature",
    promptTemplate: "/flow resume",
  },
  {
    id: "opencode-flow.off",
    subcommand: "off",
    title: "Flow: Off (desactivar gate · 0 tokens)",
    description: "Desactiva el flujo en esta sesión conservando fase y feature para /flow resume",
    promptTemplate: "/flow off",
  },
  {
    id: "opencode-flow.help",
    subcommand: "help",
    title: "Flow: Help (ayuda y comandos · 0 tokens)",
    description: "Muestra todos los subcomandos disponibles de /flow y sus reglas sin gastar tokens",
    promptTemplate: "/flow help",
  },
]

function isFeedbackPayload(value: unknown): value is FeedbackPayload {
  if (!value || typeof value !== "object") return false
  const v = value as Record<string, unknown>
  return (
    typeof v.id === "string" &&
    (v.sessionID === undefined || typeof v.sessionID === "string") &&
    typeof v.title === "string" &&
    typeof v.message === "string" &&
    (v.display === "toast" || v.display === "dialog")
  )
}

export function renderFeedback(ui: TuiPluginContext["ui"], payload: FeedbackPayload): void {
  if (!ui) return
  if (payload.display === "dialog" && typeof ui.dialog?.alert === "function") {
    void ui.dialog.alert({ title: payload.title, message: payload.message })
    return
  }
  if (typeof ui.toast?.show === "function") {
    ui.toast.show({
      title: payload.title,
      message: payload.message,
      variant: payload.variant ?? "info",
      duration: payload.kind === "status" ? 6000 : 4500,
    })
  }
}

export function setupTui(ctx: TuiPluginContext): () => void {
  const bootedAt = Date.now()
  const seen = new Set<string>()
  const cleanups: Array<() => void> = []

  const ensureSessionID = async (): Promise<{ id?: string; wasNewSession: boolean }> => {
    const route = ctx.ui?.router?.current?.()
    if (route?.type === "session" && typeof route.sessionID === "string") {
      return { id: route.sessionID, wasNewSession: false }
    }
    const list = ctx.data?.session?.list?.()
    if (list && list.length > 0 && typeof list[0]?.id === "string") {
      return { id: list[0].id, wasNewSession: false }
    }
    if (typeof ctx.client?.session?.create === "function") {
      // + New session: `SessionCreateInput` (2.4.2) sólo entiende `location.directory`; mandar
      // `directory` plano se ignora y la sesión nace en el directorio del SERVIDOR ($HOME),
      // escribiendo `.flow-feature` en `~`. Anclarla al cwd del cliente TUI lo evita.
      const created = await ctx.client.session.create({ location: { directory: process.cwd() } })
      const id = created?.id ?? created?.data?.id
      if (typeof id === "string" && id.length > 0) {
        ctx.ui?.router?.navigate?.({ type: "session", sessionID: id })
        return { id, wasNewSession: true }
      }
    }
    return { wasNewSession: false }
  }

  const dispatchFlow = async (raw?: string): Promise<void> => {
    const { id: sessionID, wasNewSession } = await ensureSessionID()
    if (!sessionID || typeof ctx.client?.session?.command !== "function") return
    // + New session: la vista de la sesión tarda unos milisegundos en montarse. Sin este tick
    // el comando llega antes de que exista el turno y el asistente no arranca hasta un segundo
    // envío. Con la sesión ya montada no hay espera.
    if (wasNewSession) await new Promise((resolve) => setTimeout(resolve, 80))
    const trimmed = (raw ?? "").trim()
    const withoutSlash = trimmed.replace(/^\/(?:flow|workflow)\s*/i, "")
    // Sin argumentos el texto va vacío: index.ts lo interpreta como `start` en fase 1 y nombra la
    // feature con el slug provisional de la sesión, en vez de mostrar la ayuda.
    await ctx.client.session.command({
      sessionID,
      name: "flow",
      text: withoutSlash,
    })
  }

  if (typeof ctx.keymap?.layer === "function") {
    ctx.keymap.layer(() => ({
      commands: [
        {
          id: "opencode-flow.main",
          title: "Flow: Pipeline de 10 fases",
          description: "Subcomandos: start · status · map · gate · next · back · rename · resume · off · help",
          group: "opencode-flow",
          palette: true,
          suggested: true,
          slash: { name: "flow", aliases: ["workflow"], arguments: true },
          run: (input?: string) => dispatchFlow(input),
        },
        ...FLOW_SUBCOMMANDS.map((item) => ({
          id: item.id,
          title: item.title,
          description: item.description,
          group: "opencode-flow",
          palette: true as const,
          run: () => dispatchFlow(item.promptTemplate),
        })),
      ],
    }))
  }

  // Entrega diferida: en "+ New session" (`router.current()` === `{ type: "home" }`) el comando
  // corre y emite el feedback ANTES de que la ruta `{ type: "session", sessionID }` monte. Pintar
  // ahí pierde el aviso (la TUI barre overlays al cambiar de pantalla). Se encola por sesión y
  // se entrega cuando esa vista está montada, con un asentamiento de 60ms para no chocar con el
  // primer render. Si el runtime no expone `router.current` (mocks), se entrega de inmediato.
  const pendingBySession = new Map<string, FeedbackPayload[]>()
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>()

  const isSessionMounted = (targetSessionID: string | undefined): boolean => {
    if (!targetSessionID) return true
    const currentFn = ctx.ui?.router?.current
    if (typeof currentFn !== "function") return true
    const route = currentFn()
    if (!route) return true
    return route.type === "session" && route.sessionID === targetSessionID
  }

  const flushSession = (sessionID: string, settleMs = 60): void => {
    const queue = pendingBySession.get(sessionID)
    if (!queue || queue.length === 0) return
    pendingBySession.delete(sessionID)
    const timer = setTimeout(() => {
      pendingTimers.delete(timer)
      for (const item of queue) {
        renderFeedback(ctx.ui, item)
      }
    }, settleMs)
    pendingTimers.add(timer)
  }

  const flushMounted = (): void => {
    for (const sessionID of [...pendingBySession.keys()]) {
      if (isSessionMounted(sessionID)) {
        flushSession(sessionID)
      }
    }
  }

  const deliver = (payload: FeedbackPayload): void => {
    if (seen.has(payload.id)) return
    seen.add(payload.id)
    if (seen.size > 100) {
      const oldest = seen.values().next().value
      if (oldest) seen.delete(oldest)
    }
    const targetSessionID = payload.sessionID
    if (targetSessionID && !isSessionMounted(targetSessionID)) {
      const queue = pendingBySession.get(targetSessionID) ?? []
      queue.push(payload)
      pendingBySession.set(targetSessionID, queue)
      // Fallback de seguridad: si el router nunca reporta el cambio en 1500ms, entregar igual.
      const fallback = setTimeout(() => {
        pendingTimers.delete(fallback)
        flushSession(targetSessionID, 0)
      }, 1500)
      pendingTimers.add(fallback)
      return
    }
    renderFeedback(ctx.ui, payload)
  }

  // `sessionID` puede faltar en el payload (o en el archivo JSON) y venir por el otro canal:
  // se hereda para que la cola sepa a qué sesión pertenece el aviso.
  const offBus = onFeedback((sessionID, payload) => {
    deliver(payload.sessionID ? payload : { ...payload, sessionID })
  })
  cleanups.push(offBus)

  if (typeof ctx.data?.listen === "function") {
    const offData = ctx.data.listen(() => {
      flushMounted()
    })
    cleanups.push(offData)
  }

  const routePollTimer = setInterval(flushMounted, 40)
  cleanups.push(() => {
    clearInterval(routePollTimer)
    for (const timer of pendingTimers) clearTimeout(timer)
    pendingTimers.clear()
    pendingBySession.clear()
  })

  const tmpDir = tmpdir()
  const prefix = "opencode-flow-fb-"

  const consumeFile = (file: string): void => {
    try {
      if (!existsSync(file)) return
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { sessionID?: unknown; payload?: unknown }
      if (!isFeedbackPayload(parsed.payload)) return
      try {
        unlinkSync(file)
      } catch {
        // Ignorar si otra instancia ya lo consumió.
      }
      const createdAt = Number(parsed.payload.id.split("-")[0])
      if (Number.isFinite(createdAt) && createdAt < bootedAt) return
      deliver(
        parsed.payload.sessionID
          ? parsed.payload
          : { ...parsed.payload, ...(typeof parsed.sessionID === "string" ? { sessionID: parsed.sessionID } : {}) },
      )
    } catch {
      // Ignorar lecturas parciales mientras el servidor escribe el archivo.
    }
  }

  const scanTmpDir = (): void => {
    try {
      for (const name of readdirSync(tmpDir)) {
        if (name.startsWith(prefix) && name.endsWith(".json")) {
          consumeFile(`${tmpDir}/${name}`)
        }
      }
    } catch {
      // Ignorar errores transitorios de lectura de directorio.
    }
  }

  scanTmpDir()
  let fsWatcher: ReturnType<typeof watch> | undefined
  try {
    fsWatcher = watch(tmpDir, (_eventType, filename) => {
      if (typeof filename === "string" && filename.startsWith(prefix) && filename.endsWith(".json")) {
        consumeFile(`${tmpDir}/${filename}`)
      }
    })
  } catch {
    // Fallback al polling periódico si fs.watch no está disponible.
  }
  const pollTimer = setInterval(scanTmpDir, 250)
  cleanups.push(() => {
    clearInterval(pollTimer)
    fsWatcher?.close()
  })

  return () => {
    for (const fn of cleanups) fn()
  }
}

export default Plugin.define({
  id: "opencode-flow",
  setup: (ctx) => setupTui(ctx as unknown as TuiPluginContext),
})
