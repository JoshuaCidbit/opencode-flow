import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { resolveProjectRoot } from "../src/index.ts"

test('raíz: project.directory === $HOME + directory "/tmp/prueba" -> directory, nunca ~', () => {
  const root = resolveProjectRoot({
    directory: "/tmp/prueba",
    project: { directory: homedir() },
  })
  assert.equal(root, "/tmp/prueba")
})

test("raíz: $HOME con barra final también cae a directory (comparación normalizada)", () => {
  const root = resolveProjectRoot({
    directory: "/tmp/prueba",
    project: { directory: `${homedir()}/` },
  })
  assert.equal(root, "/tmp/prueba")
})

test("raíz: repo Git real con workspace en src/ -> raíz del repo", () => {
  const repo = mkdtempSync(join(tmpdir(), "flow-root-"))
  const root = resolveProjectRoot({
    directory: join(repo, "src"),
    project: { directory: repo },
  })
  assert.equal(root, repo)
})

test("raíz: sin project.directory -> directory de trabajo", () => {
  assert.equal(resolveProjectRoot({ directory: "/tmp/solo-cwd" }), "/tmp/solo-cwd")
})

test("raíz: sin location -> process.cwd()", () => {
  assert.equal(resolveProjectRoot(undefined), process.cwd())
  assert.equal(resolveProjectRoot({}), process.cwd())
})

test("raíz: project.directory vacío o no string -> directory de trabajo", () => {
  assert.equal(resolveProjectRoot({ directory: "/tmp/otra", project: { directory: "" } }), "/tmp/otra")
  assert.equal(resolveProjectRoot({ directory: "/tmp/otra", project: { directory: 42 } }), "/tmp/otra")
})

// --- Raíz POR SESIÓN ---------------------------------------------------------------
// `ctx.location` es el directorio GLOBAL con el que arrancó el servidor (aquí `$HOME`);
// el proyecto real de la sesión vive en `Session.Info.location.directory`. Antes se
// calculaba una única raíz global y `/flow start` escribía `.flow-feature` en `~`.

type Execute = (input: { sessionID: string; prompt?: unknown }) => Promise<void>

async function sessionHarness(options: {
  location: { directory?: string; project?: { directory?: string } }
  sessionDirectory?: string
}): Promise<Execute> {
  let execute: Execute | undefined
  const replies: string[] = []
  const ctx = {
    location: options.location,
    options: {},
    storage: {
      get: async () => undefined,
      set: async () => undefined,
    },
    logger: { error: () => undefined, debug: () => undefined },
    session: {
      // Mock de test unitario: puede faltar por completo (ver test de fallback).
      ...(options.sessionDirectory
        ? { get: async () => ({ location: { directory: options.sessionDirectory } }) }
        : {}),
      hook: async () => ({ dispose: async () => undefined }),
      instructions: {
        entry: { put: async () => undefined, remove: async () => undefined },
      },
      synthetic: async (input: { text?: string }) => {
        replies.push(String(input.text ?? ""))
      },
      prompt: async (input: { text: string }) => {
        replies.push(input.text)
      },
    },
    tool: { hook: async () => ({ dispose: async () => undefined }) },
    command: {
      transform: async (apply: (editor: {
        add: (command: { execute: Execute }) => void
      }) => void) => {
        apply({
          add: (command: { execute: Execute }) => {
            execute = command.execute
          },
        })
        return { dispose: async () => undefined }
      },
    },
    skill: { transform: async () => ({ dispose: async () => undefined }) },
  }
  await plugin.setup(ctx as never)
  return async (sessionID, prompt) => {
    if (!execute) throw new Error("el plugin no registró /flow")
    await execute({ sessionID, prompt })
  }
}

test("raíz por sesión: ctx.location = $HOME pero Session.location.directory manda", async () => {
  const sessionDir = "/tmp/pruebas_opencode"
  mkdirSync(sessionDir, { recursive: true })
  const marker = join(sessionDir, ".flow-feature")
  rmSync(marker, { force: true })

  try {
    const run = await sessionHarness({
      location: { directory: homedir() },
      sessionDirectory: sessionDir,
    })
    await run("ses_prueba", "prueba-root")

    assert.equal(existsSync(marker), true, `.flow-feature no se escribió en ${sessionDir}`)
    assert.notEqual(sessionDir, homedir(), "el caso de prueba nunca debe ser $HOME")
    const written = JSON.parse(readFileSync(marker, "utf8")) as { slug?: string }
    assert.equal(written.slug, "prueba-root", "el marcador lleva el slug de la sesión")
    assert.equal(existsSync(join(homedir(), ".flow-feature")), false, "jamás se escribe en ~")
  } finally {
    rmSync(marker, { force: true })
  }
})

test("raíz por sesión: sin session.get cae al fallback de ctx.location (mocks viejos)", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-fallback-"))
  const marker = join(root, ".flow-feature")
  const run = await sessionHarness({ location: { directory: root } })
  await run("ses_sin_get", "fallback-root")
  assert.equal(existsSync(marker), true, "sin session.get debe seguir usando ctx.location")
  assert.equal(existsSync(join(homedir(), ".flow-feature")), false, "y nunca ~")
})
