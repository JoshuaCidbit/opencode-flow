import { readFile } from "node:fs/promises"
import { existsSync, readFileSync, readdirSync, renameSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { homedir } from "node:os"
import { Plugin } from "@opencode/plugin"
import {
  FIRST_PHASE,
  LAST_PHASE,
  badGateMessage,
  help,
  narration,
  parseCommand,
  phase,
  phaseBrief,
  phaseByGate,
  phaseMap,
  reminder,
  contextSummary,
} from "./phases.ts"
import { adoptsTickets, nextTicketsOpted, resumeTicketsOpted, satisfied, gateRequirement, verdictFor, writeTarget } from "./gate.ts"
import {
  advance,
  buildState,
  commitAdvance,
  noticeAdvance,
  resolveState,
  stateKey,
  type FlowState,
  type StateSeed,
  type StorageLike,
} from "./state.ts"
import { makeLogger, OnceLog } from "./log.ts"
import { decide, WRITING_TOOLS } from "./gate-decision.ts"
import { renderFor, scopeToFeature } from "./contract.ts"
import { provisionalSlug } from "./slug.ts"
import { reply, syncStateEntry, offMessage, publishFeedback, type FeedbackDisplay, type FeedbackVariant } from "./visibility.ts"
import { deducePhaseInfo, readFeatureMarker, writeFeatureMarker } from "./feature.ts"

const LOG_PREFIX = "[opencode-flow]"

// Único sitio donde vive el prefijo de los logs: OnceLog lo aplica; aquí sólo se usa
// para construir los loggers de arranque, que existen antes de `setup(ctx)`.
const startupLog = new OnceLog(
  { error: (message, extra) => (extra !== undefined ? console.error(message, extra) : console.error(message)) },
  LOG_PREFIX,
)

// `push()` es una función libre, así que necesita su propio guardia de "una vez".
const pushLog = new OnceLog({ error: (message) => console.error(message) }, LOG_PREFIX)

// Evita doble inyección si `context` y `generate` comparten el mismo array `event.system`.
const injectedSystems = new WeakSet<object>()

// Memoria de proceso del último error interno del gate (regla 4). /flow status lo muestra.
let lastGateError: string | undefined


// El conjunto único de herramientas de escritura vive en gate-decision.ts. Antes había una
// copia aquí sin `apply_patch`: dos listas distintas son un agujero (lo que una filtra, la
// otra lo cuela).
//
// Importante: `bash` NO está, aunque pueda escribir. Adivinar desde una cadena de comando
// bloquearía demasiado trabajo legítimo; el gate es una barrera de guía, no de seguridad.

// Portable default: resolve `flow.md` next to this module, not an absolute home path.
const HERE = dirname(fileURLToPath(import.meta.url))
const DEFAULT_CONTRACT = join(HERE, "..", "flow.md")
const SKILLS_ROOT = join(HERE, "..", "skills")

type BundledSkill = {
  id: string
  name: string
  description?: string
  path: string
  content: string
}

type SkillEditorLike = {
  list(): readonly { id: string }[]
  add(skill: BundledSkill): void
}

function unquote(value: string): string {
  const trimmed = value.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

// Skills ship with the plugin (like Superpowers): categories/<id>/SKILL.md.
//
// A9: admite frontmatter multilínea (`description: >-`, bloques `|` y listas). Un YAML
// real no cabe en una sola línea; el parser anterior partía descripciones en cuanto
// había un salto de línea. Sigue siendo deliberadamente mínimo: sólo lee `name` y
// `description`, y prefiere no devolver nada antes que devolver basura.
function frontmatter(text: string): { name?: string; description?: string } {
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/)
  if (!match) return {}
  const block = match[1]

  let name: string | undefined
  let description: string | undefined

  for (const raw of block.split(/\r?\n/)) {
    // Sólo claves en la columna 1: dentro de un bloque multilínea la sangría manda.
    if (/^\s/.test(raw)) continue
    const separator = raw.indexOf(":")
    if (separator === -1) continue
    const key = raw.slice(0, separator).trim()
    const value = raw.slice(separator + 1).trim()
    if (key !== "name" && key !== "description") continue

    const unquoted = unquote(value)
    // Indicador de bloque (>, >-, |, |-): el contenido son las líneas siguientes.
    if (/^[>|][-+]?$/.test(unquoted)) {
      const body = collectBlock(block, raw)
      if (body) {
        if (key === "name") name = body
        else description = body
      }
      continue
    }
    if (unquoted && key === "name" && name === undefined) name = unquoted
    if (unquoted && key === "description" && description === undefined) description = unquoted
  }

  return {
    ...(name ? { name } : {}),
    ...(description ? { description } : {}),
  }
}

/** Junta las líneas sangradas que siguen a un indicador de bloque. */
function collectBlock(block: string, header: string): string | undefined {
  const lines = block.split(/\r?\n/)
  const start = lines.indexOf(header)
  if (start === -1) return undefined
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim() === "") break
    if (!/^\s/.test(line)) break
    body.push(line.trim())
  }
  const joined = body.join(" ").replace(/\s+/g, " ").trim()
  return joined || undefined
}

// Skills ship with the plugin (like Superpowers): categories/<id>/SKILL.md.
function readBundledSkills(root: string): BundledSkill[] {
  const found: BundledSkill[] = []
  let categories: string[]
  try {
    categories = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  } catch {
    return found
  }

  for (const category of categories) {
    const categoryDir = join(root, category)
    let entries: string[]
    try {
      entries = readdirSync(categoryDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
    } catch {
      continue
    }
    for (const id of entries) {
      const path = join(categoryDir, id, "SKILL.md")
      let content: string
      try {
        content = readFileSync(path, "utf8")
      } catch {
        continue
      }
      if (!content.trim()) continue
      const meta = frontmatter(content)
      found.push({
        id,
        name: meta.name ?? id,
        ...(meta.description ? { description: meta.description } : {}),
        path,
        content,
      })
    }
  }
  return found.sort((a, b) => a.id.localeCompare(b.id))
}

// Only adds what is absent: never shadows the user's own edits or `npx skills` installs.
// Devuelve los ids añadidos; `ceded` son los que ya existían (no se tocan).
export function addMissingSkills(
  editor: SkillEditorLike,
  bundled: BundledSkill[],
): { added: string[]; ceded: string[] } {
  const existing = new Set(editor.list().map((skill) => String(skill.id)))
  const added: string[] = []
  const ceded: string[] = []
  for (const skill of bundled) {
    if (existing.has(skill.id)) {
      ceded.push(skill.id)
      continue
    }
    editor.add(skill)
    // A9: se añade al conjunto EN EL BUCLE. Si dos empaquetados compartieran id, el
    // segundo se cedería en vez de registrar un duplicado.
    existing.add(skill.id)
    added.push(skill.id)
  }
  return { added, ceded }
}

export { loadContract, readBundledSkills }

/** Gate B: rutas escribibles en fases 2-3 SÓLO si existían al tomar la foto. */
const ALLOWABLE_PATHS = ["CONTEXT.md", "docs/adr"]

/**
 * Gate B: foto de las rutas heredables que EXISTEN ahora.
 * Se toma en cada punto de partida — `/flow start`, `/flow resume` y `/flow back` — para que
 * la lista refleje la realidad de ESE momento. Dentro de una misma ejecución queda
 * congelada en `state.allow`: crear `CONTEXT.md` más tarde no abre el gate.
 */
export function snapshotAllow(projectRoot: string): string[] {
  return ALLOWABLE_PATHS.filter((name) => existsSync(join(projectRoot, name)))
}

/**
 * Raíz donde viven `.flow-feature` y `.scratch/`. En un repo Git real manda
 * `project.directory` (el workspace puede ser un subdirectorio como `src/`).
 * Pero cuando `project.directory` es `$HOME` —carpeta suelta con dotfiles Git en
 * casa— se usa el directorio de trabajo: JAMÁS se ensucia `~`.
 * Comparación normalizada con `resolve()`: el host puede entregar `~/` con barra final.
 */
export function resolveProjectRoot(
  location: { directory?: unknown; project?: { directory?: unknown } } | undefined,
): string {
  const cwd = typeof location?.directory === "string" && location.directory ? resolve(location.directory) : process.cwd()
  const proj =
    typeof location?.project?.directory === "string" && location.project.directory
      ? resolve(location.project.directory)
      : undefined
  if (!proj || proj === resolve(homedir())) return cwd
  return proj
}

/**
 * Directorio de una sesión a partir de la respuesta de `ctx.session.get`.
 *
 * El runtime envuelve la sesión: puede llegar `{ data: { location, subpath } }` o la forma
 * plana `{ location, subpath }`. Además, `Session.Info.location.directory` puede YA incluir
 * el `subpath` (medido en 2.4.2: sesión con `subpath: "skills"` y
 * `location.directory: /home/joshua/skills/skills`), así que sólo se concatena cuando no
 * termina ya en él; concatenar a ciegas daría `/home/joshua/skills/skills/skills`.
 *
 * Devuelve `undefined` si no hay directorio utilizable, para que el llamador caiga al fallback.
 */
export function sessionDirectory(info: unknown): string | undefined {
  const envelope = (info ?? {}) as { data?: unknown }
  const raw = (envelope.data ?? info) as
    | { location?: { directory?: unknown }; directory?: unknown; subpath?: unknown }
    | undefined
  if (!raw || typeof raw !== "object") return undefined

  const candidate =
    typeof raw.location?.directory === "string" && raw.location.directory
      ? raw.location.directory
      : typeof raw.directory === "string" && raw.directory
        ? raw.directory
        : undefined
  if (!candidate) return undefined

  const subpath = typeof raw.subpath === "string" && raw.subpath ? raw.subpath : undefined
  if (!subpath) return candidate

  const base = resolve(candidate)
  const parts = base.split("/").filter(Boolean)
  const wanted = subpath.split("/").filter((segment) => segment && segment !== "." && segment !== "..")
  if (wanted.length === 0) return base
  const tail = parts.slice(-wanted.length)
  // El último `wanted.length` tramo del directorio ya ES el subpath (ej. `.../skills/skills`).
  const already = wanted.every((segment, index) => tail[index] === segment)
  return already ? base : resolve(base, subpath)
}

// The narration line this contract asks for, e.g. "[flow] fase 5 · gate pendiente: evidencia".
const STATE_RE = /\[flow\]\s*fase\s*(\d+)\s*·\s*gate pendiente:\s*([^\n]+)/gi
const UNKNOWN_PHASE = "fase desconocida (revisar historial)"
const UNKNOWN_GATE = "gate no identificado (revisar historial)"

type Disposable = { dispose: () => Promise<void> }

export type Contract = {
  text: string
  /** Ruta efectiva: la de `options.path` si se dio, si no la empaquetada. */
  source: string
}

/**
 * Load the flow contract. A custom path can be supplied through plugin options:
 * { "package": "opencode-flow", "options": { "path": "/abs/flow.md" } }
 *
 * `options.path` afecta de verdad a lo inyectado: si ese archivo no tiene secciones
 * `## Fase N`, no se adivina; se inyecta completo y se avisa una vez.
 */
async function loadContract(options: Record<string, unknown>): Promise<Contract | undefined> {
  const custom = typeof options.path === "string" ? options.path : undefined
  const source = custom ?? DEFAULT_CONTRACT

  try {
    const text = await readFile(source, "utf8")
    if (!text.trim()) {
      startupLog.once("contract-empty", `contrato vacío: ${source}`)
      return undefined
    }
    return { text, source }
  } catch (error) {
    startupLog.once("contract-unreadable", `no pude leer el contrato en ${source}: ${String(error)}`)
    return undefined
  }
}

function partText(part: unknown): string {
  if (typeof part === "string") return part
  if (!part || typeof part !== "object") return ""
  const typed = part as { type?: unknown; text?: unknown }
  return typed.type === "text" ? String(typed.text ?? "") : ""
}

// Tolerant to either `content` (current SDK) or `parts` (older shapes).
function messageText(message: unknown): string {
  if (!message || typeof message !== "object") return ""
  const typed = message as { parts?: unknown; content?: unknown }
  const raw = Array.isArray(typed.parts) ? typed.parts : Array.isArray(typed.content) ? typed.content : []
  return raw.map(partText).join("\n")
}

// Last narration line wins. With no match we degrade honestly instead of inventing state.
function lastState(messages: unknown): { phase: string; gate: string } {
  let phase = UNKNOWN_PHASE
  let gate = UNKNOWN_GATE
  if (!Array.isArray(messages)) return { phase, gate }

  for (const message of messages) {
    for (const match of messageText(message).matchAll(STATE_RE)) {
      phase = `fase ${match[1]}`
      gate = (match[2] ?? "").trim() || UNKNOWN_GATE
    }
  }
  return { phase, gate }
}

// Estado para compactación: PRIMERO el estado persistido, y sólo si no hay, la última
// narración del historial. Nunca inventa una fase: si no consta, lo dice.
//
// Antes había dos funciones (`addendum` y `flowAddendum`) con textos casi idénticos que
// podían divergir; ahora hay una sola, con la caída dentro.
function flowAddendum(state: FlowState | undefined, messages: unknown): string {
  if (state) {
    return [
      "# Estado del flow (compactación)",
      "Además del contrato de compactación, preserva estos campos en el resumen:",
      `- Fase actual del mapa: fase ${state.fase}`,
      `- Gate pendiente: ${state.gate ?? "checkpoint aprobado por el usuario"}`,
      `- Feature: ${state.feature ?? "no declarada"}`,
      ...(state.topic ? [`- Tema inicial del usuario: ${state.topic}`] : []),
      `- Flow activo: ${state.active ? "sí" : "no"}`,
    ].join("\n")
  }

  const { phase, gate } = lastState(messages)
  return [
    "# Estado del flow (compactación)",
    "Además del contrato de compactación, preserva estos campos en el resumen:",
    `- Fase actual del mapa: ${phase}`,
    `- Gate pendiente: ${gate}`,
    '- Permiso de edición: si consta que el usuario habilitó editar código, dilo; si no consta, escribe "no consta".',
    "No hay estado persistido: estos valores salen de la última narración, no los infieras del contenido.",
    "Si la fase figura como desconocida, no la inventes: dila tal cual.",
  ].join("\n")
}

function push(event: { system?: unknown }, text: string, kind: string, deduplicate = false): void {
  // Defensive: if the event shape ever changes, never break the native request.
  if (!Array.isArray(event.system)) {
    // Silencio total en lo conversacional: esto va a log, nunca al chat ni al contexto.
    pushLog.once(`push-shape:${kind}`, `forma inesperada en ${kind} (system no es array); omito`)
    return
  }
  if (deduplicate) {
    if (injectedSystems.has(event.system)) return
    injectedSystems.add(event.system)
  }
  event.system.push({ type: "text", text })
}

export { flowAddendum, lastState }

export default Plugin.define({
  id: "opencode-flow",
  async setup(ctx) {
    // A0: logger del runtime si existe; si no, consola. Todo fallo se registra una vez.
    const log = new OnceLog(makeLogger(ctx))

    // Punto 5: sin contrato (falta, está vacío o no se pudo leer) NO se aborta. El gate y las
    // skills siguen funcionando; sólo se pierde la guía en prosa y se avisa una vez.
    const loaded = await loadContract(ctx.options ?? {})
    const contract = loaded?.text
    const contractSource = loaded?.source ?? DEFAULT_CONTRACT
    if (!contract) {
      log.once("no-contract", "sin contrato: uso el brief mínimo derivado de phases.ts. El gate y las skills siguen activos.")
    }

    const registrations: Disposable[] = []

    // `ctx.location` es el directorio GLOBAL con el que arrancó el servidor (normalmente
    // `$HOME`), no el del proyecto de cada sesión: ese vive en
    // `Session.Info.location.directory`. Sin `session.get` utilizable (mocks de tests),
    // caemos al location global de siempre para no romper nada.
    const fallbackRoot = resolveProjectRoot(ctx.location)

    /**
     * Raíz del proyecto PARA UNA SESIÓN. Consulta `ctx.session.get` y reaplica la misma
     * protección contra `$HOME`: una sesión anclada en `~` nunca escribe artefactos en `~`.
     * Si la API no existe, falla o no devuelve un directorio utilizable, usa `fallbackRoot`.
     */
    const resolveSessionRoot = async (sessionID: string): Promise<string> => {
      const get = ctx.session?.get
      if (typeof get !== "function") return fallbackRoot
      try {
        const info = await ctx.session.get({ sessionID })
        const sessionDir = sessionDirectory(info)
        if (!sessionDir) return fallbackRoot
        // `subpath` no está: seguimos en la raíz global. Con `subpath` (p. ej. `~/pruebas_opencode`
        // donde `~` tiene el `.git`) el directorio ya NO es `~`, así que no hace falta fallback.
        if (resolve(sessionDir) === resolve(homedir())) return fallbackRoot
        // `resolveProjectRoot` sigue prefiriendo la raíz del repo Git cuando existe; si
        // `project.directory` es el `.git` global de `$HOME`, lo descarta y usa `sessionDir`.
        return resolveProjectRoot({ directory: sessionDir, project: ctx.location?.project })
      } catch {
        return fallbackRoot
      }
    }

    const storage = ctx.storage as unknown as StorageLike | undefined
    if (!storage) {
      log.once("no-storage", "ctx.storage no disponible; el estado no persistirá entre requests")
    }

    const writeState = async (sessionID: string, state: FlowState): Promise<void> => {
      if (!storage) return
      await storage.set(stateKey(sessionID), state)
    }

    // A5: `readState` es PURO. Resuelve { state, ownerID } sin escribir ni tocar disco
    // más allá de leer storage. El auto-avance lo invoca el llamador, explícito.
    const readState = async (sessionID: string): Promise<{ state: FlowState; ownerID: string } | undefined> => {
      if (!storage) return undefined
      try {
        return await resolveState(
          storage,
          async (id) => {
            try {
              const info = (await ctx.session.get({ sessionID: id })) as { parentID?: string | null } | undefined
              return info ?? undefined
            } catch {
              return undefined
            }
          },
          sessionID,
        )
      } catch (error) {
        // A4: try/catch en la LECTURA de estado. Nunca rompe la petición nativa.
        log.once("readState", `readState falló: ${String(error)}`)
        return undefined
      }
    }

    // A5: avance explícito. El llamador decide cuándo; sólo escribe si hubo cambio.
    const advanceState = async (
      resolved: { state: FlowState; ownerID: string } | undefined,
    ): Promise<{ state: FlowState; ownerID: string; wrote: boolean } | undefined> => {
      if (!resolved || !storage) return resolved ? { ...resolved, wrote: false } : undefined
      const root = await resolveSessionRoot(resolved.ownerID)
      const next = advance(resolved.state, (fase, feature) => satisfied(fase, feature, root), LAST_PHASE)
      const committed = await commitAdvance(storage, resolved.ownerID, resolved.state, next)
      // Punto (b): el entry visible se refresca en CADA cambio de estado, incluido el
      // auto-avance. Si el runtime no lo expone, syncStateEntry devuelve false y seguimos.
      if (committed.wrote) {
        await syncStateEntry(ctx.session as never, resolved.ownerID, committed.state)
        // Punto (g): si la fase subió sola (escribió el artefacto), hay que decirlo.
        const notice = noticeAdvance(resolved.state, committed.state)
        if (notice) log.once(`advance:${resolved.ownerID}`, notice)
      }
      return { state: committed.state, ownerID: resolved.ownerID, wrote: committed.wrote }
    }

    // `/flow` is a user act, not a model decision. Same logic for both names: there is no alias field.
    if (ctx.command) {
      const execute = async (input: { sessionID: string; prompt?: unknown }): Promise<void> => {
        const prompt = input.prompt
        const text =
          typeof prompt === "string"
            ? prompt
            : typeof (prompt as { text?: unknown } | undefined)?.text === "string"
              ? (prompt as { text: string }).text
              : ""
        // A5: lectura pura -> avance explícito. La fase ya viene actualizada.
        const resolved = await readState(input.sessionID)
        const moved = await advanceState(resolved)
        // A3: escrituras al dueño; el hijo nunca es dueño del estado.
        const owner = moved?.ownerID ?? input.sessionID
        const previous = moved?.state
        // Los artefactos se resuelven contra el directorio REAL de la sesión, no contra
        // `ctx.location` (que es el directorio global con el que arrancó el servidor).
        const root = await resolveSessionRoot(owner)
        // P3: `active` decide si un texto raro es un subcomando mal escrito (ayuda) o la
        // descripción de una feature nueva. Se lee del estado YA resuelto; la rama de ayuda
        // no escribe nada, así que esta lectura no es un efecto.
        const parsed = parseCommand(text ?? "", { active: previous?.active === true })
        // Gate B: lo que existía al hacer `/flow start`; se arrastra en cada transición.
        const inheritedAllow = previous?.allow ? { allow: previous.allow } : {}

        /**
         * Único camino de escritura de un cambio de estado: persiste y sincroniza el entry
         * de instructions (punto 1b: "en cada cambio de estado", no sólo en start/off).
         */
        const commit = async (seed: StateSeed): Promise<FlowState> => {
          const state = buildState(seed)
          await writeState(owner, state)
          await syncStateEntry(ctx.session as never, input.sessionID, state)
          return state
        }

        const notify = async (
          kind: string,
          title: string,
          message: string,
          options: { variant?: FeedbackVariant; display?: FeedbackDisplay } = {},
        ): Promise<void> => {
          await publishFeedback(ctx.session as never, input.sessionID, {
            kind,
            title,
            message,
            variant: options.variant ?? "info",
            display: options.display ?? "toast",
          })
        }

        switch (parsed.kind) {
          case "help": {
            // P3: rama SIN efectos. No escribe estado, no toca `entry.put/remove`: se lee el
            // estado (ya resuelto arriba) y se contesta. Un `/flow stauts` no puede alterar nada.
            const reason = parsed.reason ? `${parsed.reason}\n\n` : ""
            const body = `${reason}${help({ active: previous?.active === true })}`
            await notify("help", "opencode-flow · Ayuda y subcomandos", body, {
              variant: parsed.reason ? "warning" : "info",
              display: "dialog",
            })
            await reply(ctx.session as never, input.sessionID, body)
            return
          }
          case "map": {
            // Rama SIN efectos: imprime el mapa de las 10 fases.
            const table = phaseMap()
            await notify("map", "opencode-flow · Mapa de 10 fases", table, {
              variant: "info",
              display: "dialog",
            })
            await reply(ctx.session as never, input.sessionID, table)
            return
          }
          case "bad-gate": {
            const msg = badGateMessage(parsed.name)
            await notify("bad-gate", "opencode-flow · Gate inválido", msg, { variant: "warning", display: "dialog" })
            await reply(ctx.session as never, input.sessionID, msg)
            return
          }
          case "off": {
            // No usa `commit`: apagar significa BORRAR el entry, no escribir otro.
            await writeState(
              owner,
              buildState({
                fase: previous?.fase ?? 1,
                ...(previous?.gate ? { gate: previous.gate } : {}),
                ...(previous?.feature ? { feature: previous.feature } : {}),
                ...(previous?.topic ? { topic: previous.topic } : {}),
                ...inheritedAllow,
                active: false,
              }),
            )
            // Punto (b): el entry desaparece al apagar. Si el runtime no expone la API,
            // seguimos: el silencio del flow ya es la señal.
            await syncStateEntry(ctx.session as never, input.sessionID, undefined)
            const msg = offMessage(previous)
            await notify("off", "opencode-flow · Desactivado", msg, { variant: "info", display: "dialog" })
            await reply(
              ctx.session as never,
              input.sessionID,
              msg,
            )
            return
          }
          case "status": {
            if (!previous || !previous.active) {
              const msg = reminder()
              await notify("status", "opencode-flow · Inactivo", msg, { variant: "info", display: "dialog" })
              await reply(ctx.session as never, input.sessionID, msg)
              return
            }
            const requirement = gateRequirement(previous.fase, previous.feature, root, previous.ticketsOpted)
            const summary = [
              contextSummary(previous),
              requirement ?? "gate: declarativo",
              ...(previous.topic ? [`tema: ${previous.topic}`] : []),
              ...(lastGateError ? [`AVISO: ${lastGateError}`] : []),
            ].join(" · ")
            await notify("status", `opencode-flow · Fase ${previous.fase}`, summary, { variant: "info", display: "dialog" })
            await reply(ctx.session as never, input.sessionID, summary)
            return
          }
          case "gate": {
            const target = phaseByGate(parsed.gate)
            if (!target) {
              await reply(ctx.session as never, input.sessionID, badGateMessage(parsed.gate))
              return
            }
            const advanced = target.n >= LAST_PHASE ? target.n : target.n + 1
            // Nunca retrocede si el usuario cierra un gate anterior a su fase actual.
            const next = Math.max(previous?.fase ?? FIRST_PHASE, advanced)
            const nextPhase = phase(next)
            const gate = nextPhase?.gate
            await commit({
              fase: next,
              ...(gate ? { gate } : {}),
              ...(previous?.feature ? { feature: previous.feature } : {}),
              ...(previous?.topic ? { topic: previous.topic } : {}),
              // Cerrar la puerta de tickets ES comprometerse con ellos, aunque un resume
              // previo hubiera fijado `ticketsOpted:false`.
              ...(target.n === 6 ? { ticketsOpted: true } : previous?.ticketsOpted === undefined ? {} : { ticketsOpted: previous.ticketsOpted }),
              ...inheritedAllow,
              active: true,
            })
            await notify(
              "gate",
              `opencode-flow · Gate "${parsed.gate}" aprobado → Fase ${next}`,
              `Feature: ${previous?.feature ?? "sin nombre"} · Gate pendiente: ${gate ?? "ninguno"}`,
              { variant: "success" },
            )
            await reply(ctx.session as never, input.sessionID, phaseBrief(next, previous?.feature), { resume: true })
            return
          }
          case "start": {
            const entry = phase(parsed.fase)
            const gate = entry?.gate
            // Gate B: se congela lo que EXISTÍA ahora. Si se crea CONTEXT.md después,
            // no se cuela: el gate no se abre a posteriori.
            const allow = snapshotAllow(root)
            // C1: sin slug explícito se usa el provisional del sessionID. Así el gate
            // funciona desde el primer turno sin obligar a bautizar la feature.
            const explicit = parsed.feature
            // Punto (e): si no hay estado ni slug explícito pero hay UN marcador en disco,
            // se OFRECE retomarlo (adoptando el slug) en vez de arrancar una feature nueva
            // inventada. Es la única huella de un flow anterior en este proyecto.
            const marker = !explicit && !previous ? readFeatureMarker(root) : undefined
            const feature = explicit ?? previous?.feature ?? marker?.slug ?? provisionalSlug(input.sessionID)
            const provisional = !explicit && !previous?.feature && !marker
            const topic = parsed.topic ?? (feature === previous?.feature ? previous?.topic : undefined)
            // Uniforme con resume: si ya hay tickets en disco, se adoptan (lo escrito manda).
            const ticketsOpted = previous?.ticketsOpted ?? (adoptsTickets({ feature }, root) ? true : undefined)
            await commit({
              fase: parsed.fase,
              ...(gate ? { gate } : {}),
              feature,
              ...(topic ? { topic } : {}),
              ...(provisional ? { slugProvisional: true } : {}),
              ...(ticketsOpted === undefined ? {} : { ticketsOpted }),
              ...(allow.length > 0 ? { allow } : {}),
              active: true,
            })
            // Punto (e): el marcador en la raíz deja huella en disco para retomar sin storage.
            writeFeatureMarker(root, feature)
            const offer = marker ? `[flow] he encontrado .flow-feature: retomo "${marker.slug}" (creado ${marker.createdAt}).\n` : ""
            await notify(
              "start",
              `opencode-flow · Fase ${parsed.fase} (${entry?.name ?? "inicio"})`,
              `Feature: ${feature} · Gate: ${gate ?? "declarativo"}`,
              { variant: "success" },
            )
            await reply(
              ctx.session as never,
              input.sessionID,
              // Regla 3: es el ÚNICO fallo que se comunica al usuario, y sólo tras su
              // acto explícito (/flow start). Si el runtime no permite el hook, el flow
              // sólo guía: no debe fingir que bloquea.
              `${offer}${gateAvailable
                ? phaseBrief(parsed.fase, feature, topic)
                : `${phaseBrief(parsed.fase, feature, topic)}\n\nAVISO: gate de escritura no disponible en este runtime: el flow solo guía, no bloquea.`}`,
              { resume: true },
            )
            return
          }
          case "next": {
            if (!previous || !previous.active) {
              await reply(ctx.session as never, input.sessionID, reminder())
              return
            }
            const next = Math.min(previous.fase + 1, LAST_PHASE)
            const entry = phase(next)
            // Puerta 7: si se pasa por la 6 (o se llega a la 7 viniendo de ella), los
            // tickets SÍ son requisito: el usuario eligió el camino con tickets. Pero un
            // `false` explícito (resume en 6/7 sin tickets) se conserva: camino tdd.
            // El tri-estado evita que un resume/start posterior convierta tdd en compromiso.
            const opted = nextTicketsOpted(previous, root)
            await commit({
              fase: next,
              ...(entry?.gate ? { gate: entry.gate } : {}),
              ...(previous.feature ? { feature: previous.feature } : {}),
              ...(previous.topic ? { topic: previous.topic } : {}),
              ...(previous.slugProvisional ? { slugProvisional: true } : {}),
              ...(opted === undefined ? {} : { ticketsOpted: opted }),
              ...inheritedAllow,
              active: true,
            })
            await notify(
              "next",
              next === previous.fase ? `opencode-flow · Ya en fase ${LAST_PHASE}` : `opencode-flow · Avanzó a Fase ${next}`,
              `Feature: ${previous.feature ?? "sin nombre"} · Gate: ${entry?.gate ?? "ninguno"}`,
              { variant: next === previous.fase ? "warning" : "success" },
            )
            await reply(
              ctx.session as never,
              input.sessionID,
              next === previous.fase
                ? `${narration(next, entry?.gate ?? "ninguno")}\nYa estás en la fase ${LAST_PHASE}; no hay siguiente.`
                : phaseBrief(next, previous.feature),
              { resume: next !== previous.fase },
            )
            return
          }
          case "back": {
            if (!previous || !previous.active) {
              await reply(ctx.session as never, input.sessionID, reminder())
              return
            }
            const target = Math.max(FIRST_PHASE, previous.fase - parsed.steps)
            const entry = phase(target)
            // Punto 4: retroceder también es un nuevo punto de partida: se recalcula la foto.
            const allow = snapshotAllow(root)
            await commit({
              fase: target,
              ...(entry?.gate ? { gate: entry.gate } : {}),
              ...(previous.feature ? { feature: previous.feature } : {}),
              ...(previous.topic ? { topic: previous.topic } : {}),
              ...(previous.slugProvisional ? { slugProvisional: true } : {}),
              allow,
              active: true,
            })
            await notify(
              "back",
              `opencode-flow · Retrocedió a Fase ${target}`,
              `Feature: ${previous.feature ?? "sin nombre"} · Gate reabierto: ${entry?.gate ?? "ninguno"}`,
              { variant: "warning" },
            )
            await reply(
              ctx.session as never,
              input.sessionID,
              `${narration(target, entry?.gate ?? "ninguno")}\n${phaseBrief(target, previous.feature)}\n\nAVISO: retroceder reabre el gate y sus artefactos. No borra lo escrito.`,
              { resume: true },
            )
            return
          }
          case "rename": {
            if (!previous || !previous.active) {
              await reply(ctx.session as never, input.sessionID, reminder())
              return
            }
            const oldFeature = previous.feature
            const newFeature = parsed.feature
            // C1: si el slug era provisional, mover los artefactos ya escritos. Nunca
            // pisa un destino existente: avisa y deja las cosas donde están.
            let moved = false
            let conflict = false
            if (oldFeature && oldFeature !== newFeature) {
              const from = join(root, ".scratch", oldFeature)
              const to = join(root, ".scratch", newFeature)
              if (existsSync(from)) {
                if (existsSync(to)) conflict = true
                else {
                  try {
                    renameSync(from, to)
                    moved = true
                  } catch (error) {
                    log.once("rename", `no pude mover .scratch/${oldFeature}: ${String(error)}`)
                  }
                }
              }
            }
            await commit({
              fase: previous.fase,
              ...(previous.gate ? { gate: previous.gate } : {}),
              feature: newFeature,
              ...(previous.topic ? { topic: previous.topic } : {}),
              ...(previous.slugProvisional ? { slugProvisional: true } : {}),
              ...(previous.ticketsOpted === undefined ? {} : { ticketsOpted: previous.ticketsOpted }),
              ...inheritedAllow,
              active: true,
            })
            const renameMsg =
              `[flow] feature renombrada: ${oldFeature ?? "(ninguna)"} → ${newFeature}` +
              (moved ? ` · movido .scratch/${oldFeature}/` : "") +
              (conflict ? ` · AVISO: .scratch/${newFeature}/ ya existía, no he movido nada` : "")
            await notify("rename", "opencode-flow · Feature renombrada", renameMsg, {
              variant: conflict ? "warning" : "success",
            })
            await reply(ctx.session as never, input.sessionID, renameMsg)
            return
          }
          case "resume": {
            // Punto (e): sin sesión previa, se mira el marcador `.flow-feature` del proyecto
            // y la fase se DEDUCE de los artefactos en disco en vez de adivinarse.
            const marker = parsed.feature ? undefined : readFeatureMarker(root)
            const feature = parsed.feature ?? previous?.feature ?? marker?.slug ?? provisionalSlug(input.sessionID)
            const provisional = !parsed.feature && !previous?.feature && !marker
            const topic = !parsed.feature || parsed.feature === previous?.feature ? previous?.topic : undefined
            // Estado en storage MANDA sobre la deducción: si hay estado, su fase es la última
            // decisión explícita del usuario (next/back/gate), no una conjetura por artefactos.
            // Sólo sin estado se deduce, y entonces se dice qué se dedujo y por qué.
            const deduction = deducePhaseInfo(root, feature)
            const fromState = previous?.fase !== undefined
            const fase = previous?.fase ?? (feature ? deduction.fase : FIRST_PHASE)
            // Que un artefacto exista en disco NO significa que estuviera aprobado: pudo ser
            // un borrador que nadie aceptó. La deducción es una conjetura sobre el disco, así
            // que siempre se dice qué se dedujo, por qué, y cómo corregirlo.
            const desdeDisco = !fromState && feature ? deduction.reason : undefined
            const caveat = "que exista no significa que estuviera aprobado: si era un borrador, corrígelo con /flow back"
            const why = fromState
              ? `fase ${fase} del estado guardado en la sesión (el disco no la reemplaza); si no era la esperada, corrige con /flow back`
              : desdeDisco
                ? `fase ${fase} deducida de ${desdeDisco} (${caveat})`
                : `fase ${fase} sin artefactos en disco que la sostengan (${caveat})`
            const entry = phase(fase)
            // Punto 4: el resume es un NUEVO punto de partida, así que la foto se recalcula.
            // Si se reutilizara `previous.allow`, un flow retomado tras crear CONTEXT.md
            // arrastraría una foto vieja y el gate quedaría cerrado sin motivo.
            const allow = snapshotAllow(root)
            // Puerta 7: `false` explícito significa "retomé ya en 6/7 sin tickets: camino tdd".
            // Así un `/flow next` posterior desde la 6 deducida no promete tickets inexistentes.
            // Retomar por debajo de la 6 no fija nada: dejar 6→7 sigue siendo el camino con tickets.
            const ticketsOpted = resumeTicketsOpted(
              { fase, feature, ...(previous?.ticketsOpted === undefined ? {} : { ticketsOpted: previous.ticketsOpted }) },
              root,
              Boolean(previous),
            )
            await commit({
              fase,
              ...(entry?.gate ? { gate: entry.gate } : {}),
              feature,
              ...(topic ? { topic } : {}),
              ...(provisional || previous?.slugProvisional ? { slugProvisional: true } : {}),
              ...(ticketsOpted === undefined ? {} : { ticketsOpted }),
              allow,
              active: true,
            })
            writeFeatureMarker(root, feature)
            await notify(
              "resume",
              `opencode-flow · Retomado en Fase ${fase}`,
              `Feature: ${feature} · ${why}`,
              { variant: "success" },
            )
            await reply(
              ctx.session as never,
              input.sessionID,
              `${marker && !parsed.feature && !previous?.feature ? `[flow] retomo la feature marcada: ${feature} (fase ${fase} deducida de los artefactos)\n` : ""}` +
                `[flow] reactivado en fase ${fase} · feature ${feature}\n` +
                `[flow] por qué: ${why}` +
                `\n` +
                `${phaseBrief(fase, feature, topic)}`,
              { resume: true },
            )
            return
          }
        }
      }

      registrations.push(
        await ctx.command.transform((editor) => {
          editor.add({
            name: "flow",
            description: "Pipeline de 10 fases con gates · Subcomandos: start | status | map | gate | next | back | rename | resume | off | help",
            execute,
          })
          editor.add({
            name: "workflow",
            description: "Alias de /flow (start | status | map | gate | next | back | rename | resume | off | help)",
            execute,
          })
        }),
      )
    }

    // Active: bloque común del contrato + sección de la fase actual, reconstruidos en cada
    // petición (lo inyectado en system NO persiste en el historial).
    // Inactive: total silence. Not even a reminder: the flow is opt-in and stays invisible.
    // Deduplicado por identidad de `event.system` para evitar doble inyección si un runtime
    // dispara `context` y `generate` en la misma petición.
    for (const kind of ["context", "generate"] as const) {
      registrations.push(
        await ctx.session.hook(kind, async (event) => {
          const sessionID = String((event as { sessionID?: unknown }).sessionID ?? "")
          const resolved = sessionID ? await readState(sessionID) : undefined
          const moved = await advanceState(resolved)
          const state = moved?.state
          if (!state || !state.active) return

          // Punto 4: el contrato efectivo es el que cargó `options.path` (o el empaquetado).
          // Punto 5: sin contrato, brief mínimo derivado de phases.ts (aviso ya registrado).
          const rendered = contract ? renderFor(contract, state.fase) : undefined
          if (rendered?.degraded) {
            log.once(
              `contract-degraded:${kind}`,
              `el contrato no tiene secciones '## Fase N' (${contractSource}); inyecto el archivo completo como degradación`,
            )
          }
          push(event, scopeToFeature(rendered?.text ?? phaseBrief(state.fase, state.feature), state.feature), kind, true)
        }),
      )
    }

    // Compaction: storage-first addendum, narration line as fallback, never an invented phase.
    registrations.push(
      await ctx.session.hook("compaction", async (event) => {
        const sessionID = String((event as { sessionID?: unknown }).sessionID ?? "")
        const resolved = sessionID ? await readState(sessionID) : undefined
        const moved = await advanceState(resolved)
        push(event, flowAddendum(moved?.state, event.messages), "compaction")
      }),
    )

    // Sin spec no hay código. If the runtime has no tool hooks, say so and carry on unarmed
    // rather than breaking the session.
    const gateAvailable = Boolean(ctx.tool && typeof ctx.tool.hook === "function")
    if (!gateAvailable) {
      log.once("no-tool-hook", "ctx.tool.hook no disponible: el gate de escritura queda desactivado")
    } else {
      registrations.push(
        await ctx.tool.hook("execute.before", async (event) => {
          const tool = String((event as { tool?: unknown }).tool ?? "")
          const sessionID = String((event as { sessionID?: unknown }).sessionID ?? "")

          // A5 + regla 4: la decisión se resuelve en orden (filtro -> estado -> falla abierta).
          // Lectura: no toca storage ni disco.
          let resolved: { state: FlowState; ownerID: string } | undefined
          let internalError: unknown
          if (WRITING_TOOLS.has(tool.toLowerCase())) {
            try {
              const base = sessionID ? await readState(sessionID) : undefined
              resolved = await advanceState(base)
            } catch (error) {
              internalError = error
            }
          }

          const decision = decide({
            tool,
            ...(resolved?.state ? { state: resolved.state } : {}),
            ...(internalError !== undefined ? { internalError } : {}),
          })

          if (decision.kind === "free" || decision.kind === "allow") return

          if (decision.kind === "fail-open") {
            // Regla 4: permitir la escritura, registrar una vez y guardar para /flow status.
            lastGateError = `error interno en el gate: ${decision.error}`
            log.once("gate-internal", lastGateError)
            return
          }

          // `evaluate`: toda la política de fases y de rutas vive en gate.ts.
          if (!resolved?.state) return
          const state = resolved.state
          // La raíz del gate es la de la sesión que escribe, no la global del servidor.
          const root = await resolveSessionRoot(resolved.ownerID)
          const target = writeTarget(tool, (event as { input?: unknown }).input, root)
          const verdict = verdictFor(
            {
              projectRoot: root,
              fase: state.fase,
              ...(state.feature ? { feature: state.feature } : {}),
              ...(state.allow ? { allow: state.allow } : {}),
              ...(state.ticketsOpted === true ? { ticketsOpted: true } : {}),
            },
            target,
          )
          if (verdict.allow) return
          throw new Error(`GATE: ${verdict.reason}`)
        }),
      )
    }

    // Bundled skills: registered in memory only; disk copies (user's or npx) win.
    const bundled = readBundledSkills(SKILLS_ROOT)
    if (bundled.length > 0 && ctx.skill && typeof ctx.skill.transform === "function") {
      registrations.push(
        await ctx.skill.transform((editor) => {
          const { added, ceded } = addMissingSkills(editor as unknown as SkillEditorLike, bundled)
          // A9: registrar los ids cedidos hace visible por qué NO se instaló una skill
          // empaquetada. Silenciarlo haría creer que el bundle está roto.
          if (added.length > 0) {
            log.debug("skills-added", `skills empaquetadas registradas (${added.length}): ${added.join(", ")}`)
          }
          if (ceded.length > 0) {
            log.debug(
              "skills-ceded",
              `skills NO registradas porque ya existían (${ceded.length}): ${ceded.join(", ")}. Ganó la copia del usuario.`,
            )
          }
        }),
      )
    }

    // Éxito de arranque: nivel debug, nunca una línea visible (regla 2).
    log.debug(
      "startup",
      `contrato ${contract ? `${Buffer.byteLength(contract, "utf8")} bytes desde ${contractSource}` : "AUSENTE (brief mínimo)"}, ${bundled.length} skills empaquetadas, ${storage ? "storage disponible" : "storage NO disponible"}, gate ${gateAvailable ? "armado" : "DESARMADO"}`,
    )
    return async () => {
      await Promise.all(registrations.map((registration) => registration.dispose()))
    }
  },
})
