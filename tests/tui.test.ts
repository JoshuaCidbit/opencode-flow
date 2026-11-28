import { test } from "node:test"
import assert from "node:assert/strict"
import { publishFeedback } from "../src/visibility.ts"
import { FLOW_SUBCOMMANDS, setupTui, type TuiPluginContext } from "../src/tui.ts"

/**
- Monta el entrypoint TUI con un contexto falso y devuelve cómo invocar `/flow`.
-  La única forma de alcanzar `dispatchFlow` desde fuera es el comando registrado en el keymap,
-  así que el harness lo captura ahí en vez de duplicar su lógica de parseo. */
function harness(ctx: Partial<TuiPluginContext>): { run: (input?: string) => Promise<void>; dispose: () => void } {
  const commands: Array<{ id?: string; run: (input?: string) => void | false | Promise<void> }> = []
  const dispose = setupTui({
    ...ctx,
    keymap: {
      layer: (factory) => {
        commands.push(...(factory().commands ?? []))
      },
    },
  })
  const main = commands.find((command) => command.id === "opencode-flow.main")
  if (!main) throw new Error("no se registró el comando principal de /flow")
  return { run: async (input?: string) => { await main.run(input) }, dispose }
}

test("v0.3.3: FLOW_SUBCOMMANDS documenta todos los subcomandos principales", () => {
  const names = FLOW_SUBCOMMANDS.map((s) => s.subcommand)
  for (const expected of ["start", "status", "map", "gate", "next", "back", "rename", "resume", "off", "help"]) {
    assert.ok(names.includes(expected), `falta subcomando ${expected}`)
  }
})

test("v0.3.7: dispatchFlow manda text vacío en /flow y en comando vacío", async () => {
  const seen: Array<{ sessionID: string; name: string; text: string }> = []
  const h = harness({
    client: {
      session: {
        command: async (input: { sessionID: string; name: string; text: string }) => {
          seen.push(input)
        },
      },
    },
    ui: { router: { current: () => ({ type: "session", sessionID: "ses_abc123def456" }) } },
  })

  await h.run("/flow")
  await h.run("")

  // Blindaje: los subcomandos explícitos siguen viajando tal cual.
  await h.run("/flow help")
  await h.run("/flow status")

  assert.deepEqual(seen, [
    { sessionID: "ses_abc123def456", name: "flow", text: "" },
    { sessionID: "ses_abc123def456", name: "flow", text: "" },
    { sessionID: "ses_abc123def456", name: "flow", text: "help" },
    { sessionID: "ses_abc123def456", name: "flow", text: "status" },
  ])
  assert.ok(
    seen.slice(0, 2).every((call) => call.text === ""),
    '"/flow" y "" arrancan en fase 1: no deben mandar "help"',
  )

  h.dispose()
})

test("v0.3.7: crea la sesión desde + New session y espera un tick antes de enviar", async () => {
  const seen: Array<{ sessionID: string; name: string; text: string }> = []
  const created: Array<Record<string, unknown> | undefined> = []
  let navigated: string | undefined
  let startedAt = 0
  let commandAt = Number.POSITIVE_INFINITY

  const h = harness({
    client: {
      session: {
        create: async (input?: Record<string, unknown>) => {
          created.push(input)
          return { id: "ses_new" }
        },
        command: async (input: { sessionID: string; name: string; text: string }) => {
          commandAt = Date.now() - startedAt
          seen.push(input)
        },
      },
    },
    ui: {
      router: {
        // Pantalla "+ New session": no hay sesión en la ruta ni en el listado.
        current: () => ({ type: "home" }),
        navigate: (destination: { type: "session"; sessionID: string }) => {
          navigated = destination.sessionID
        },
      },
    },
  })

  startedAt = Date.now()
  await h.run("/flow")

  assert.equal(navigated, "ses_new")
  // Sin esto la sesión nace en el directorio del servidor ($HOME) y el flow escribe en `~`.
  assert.deepEqual(created, [{ location: { directory: process.cwd() } }])
  assert.deepEqual(seen, [{ sessionID: "ses_new", name: "flow", text: "" }])
  assert.ok(commandAt >= 80, `esperó ~80ms antes de enviar (esperó ${commandAt}ms)`)

  h.dispose()
})

test("v0.3.3: publishFeedback pinta toast y dialog en TUI sin escribir en instructions.entry (P3)", async () => {
  let entryPuts = 0
  const toasts: Array<{ title?: string; message: string }> = []
  const dialogs: Array<{ title: string; message: string }> = []
  const registeredCommands: Array<{ id?: string; title?: string; description?: string }> = []

  const dispose = setupTui({
    keymap: {
      layer: (factory) => {
        const layer = factory()
        registeredCommands.push(...(layer.commands ?? []))
      },
    },
    ui: {
      toast: {
        show: (opts) => { toasts.push(opts) },
      },
      dialog: {
        alert: async (opts) => { dialogs.push(opts) },
      },
    },
  })

  assert.ok(registeredCommands.length >= 11, "debe registrar /flow y sus 10 subcomandos")

  const session = {
    instructions: {
      entry: {
        put: async () => { entryPuts += 1 },
      },
    },
  }

  await publishFeedback(session, "ses_1", {
    kind: "status",
    title: "opencode-flow · Fase 1",
    message: "[flow] fase 1 · activo",
    variant: "info",
    display: "toast",
  })

  assert.equal(toasts.length, 1)
  assert.equal(toasts[0]?.title, "opencode-flow · Fase 1")
  assert.equal(entryPuts, 0, "publishFeedback no debe tocar instructions.entry")

  await publishFeedback(session, "ses_1", {
    kind: "map",
    title: "opencode-flow · Mapa",
    message: "| 1 | Entender |",
    variant: "info",
    display: "dialog",
  })

  assert.equal(dialogs.length, 1)
  assert.equal(dialogs[0]?.title, "opencode-flow · Mapa")
  assert.equal(entryPuts, 0, "map/help tampoco deben tocar instructions.entry")

  dispose()
})
