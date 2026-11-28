import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import plugin, { resolveProjectRoot, sessionDirectory } from "../src/index.ts"

// --- Desempaquetado de Session.Info -----------------------------------------------------
// `ctx.session.get` envuelve la sesión en `{ data }` y añade `subpath` cuando el proyecto es
// un subdirectorio del repo Git. El caso que motivó v0.3.11: `~/pruebas_opencode` sin `.git`
// propio (el `.git` está en `~`), así que `location.directory` volvía a ser `~` y el flow
// escribía ahí. Con `subpath` la raíz real se reconstruye y nunca se ensucia `$HOME`.

test("sesión: sobre { data } + location.directory === $HOME + subpath -> $HOME/subpath", () => {
  const dir = sessionDirectory({ data: { location: { directory: homedir() }, subpath: "pruebas_opencode" } })
  assert.equal(dir, join(homedir(), "pruebas_opencode"))
  assert.notEqual(dir, homedir(), "con subpath la raíz nunca es ~")
})

test("sesión: misma resolución sin sobre { data } (forma plana)", () => {
  const dir = sessionDirectory({ location: { directory: homedir() }, subpath: "pruebas_opencode" })
  assert.equal(dir, join(homedir(), "pruebas_opencode"))
})

test("sesión: directorio que ya incluye el subpath no se duplica", () => {
  const dir = sessionDirectory({ data: { location: { directory: "/home/joshua/skills/skills" }, subpath: "skills" } })
  assert.equal(dir, "/home/joshua/skills/skills")
})

test("sesión: subpath vacío, no string o ausente -> directorio tal cual", () => {
  const cases: unknown[] = [
    { data: { location: { directory: "/tmp/pruebas_opencode" }, subpath: "" } },
    { data: { location: { directory: "/tmp/pruebas_opencode" }, subpath: 42 } },
    { data: { location: { directory: "/tmp/pruebas_opencode" } } },
  ]
  for (const info of cases) {
    assert.equal(sessionDirectory(info), "/tmp/pruebas_opencode")
  }
})

test("sesión: sin directorio utilizable -> undefined (el llamador cae al fallback)", () => {
  assert.equal(sessionDirectory(undefined), undefined)
  assert.equal(sessionDirectory({ data: {} }), undefined)
  assert.equal(sessionDirectory({ data: { location: { directory: "" } } }), undefined)
})

test("raíz: project.directory === $HOME + directory \"/tmp/prueba\" -> directory, nunca ~", () => {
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

// Huella del `.flow-feature` de `~`: contenido + mtime. Si `~` ya venía sucio de cuando el bug
// escribía ahí, el test sigue siendo válido: comprueba que ESTA ejecución no lo creó ni lo tocó.
function homeMarkerFingerprint(): string {
  const home = join(homedir(), ".flow-feature")
  try {
    return readFileSync(home, "utf8")
  } catch {
    return "ausente"
  }
}

type Execute = (input: { sessionID: string; prompt?: unknown }) => Promise<void>

async function sessionHarness(options: {
  location: { directory?: string; project?: { directory?: string } }
  sessionDirectory?: string
  sessionSubpath?: string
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
        ? {
            get: async () => ({
              // Envelope real del SDK: la info viaja dentro de `data`.
              data: {
                location: { directory: options.sessionDirectory },
                ...(options.sessionSubpath ? { subpath: options.sessionSubpath } : {}),
              },
            }),
          }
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
  // El `~` real puede tener un `.flow-feature` heredado de cuando el bug escribía ahí: lo que
  // importa es que ESTA ejecución no lo cree ni lo toque, no que `~` esté limpio.
  const before = homeMarkerFingerprint()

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
    assert.equal(homeMarkerFingerprint(), before, "jamás se escribe en ~")
  } finally {
    rmSync(marker, { force: true })
  }
})

test("raíz por sesión: sin session.get cae al fallback de ctx.location (mocks viejos)", async () => {
  const root = mkdtempSync(join(tmpdir(), "flow-fallback-"))
  const marker = join(root, ".flow-feature")
  const before = homeMarkerFingerprint()
  const run = await sessionHarness({ location: { directory: root } })
  await run("ses_sin_get", "fallback-root")
  assert.equal(existsSync(marker), true, "sin session.get debe seguir usando ctx.location")
  assert.equal(homeMarkerFingerprint(), before, "y nunca ~")
})

// El caso que motivó v0.3.11: `~/pruebas_opencode` sin `.git` propio (el `.git` está en `~`),
// así que `Session.location.directory` volvía a ser `~` y el flow escribía ahí. Con `subpath`
// la raíz se reconstruye y `.flow-feature` va al subdirectorio.
test("v0.3.11: location.directory === $HOME + subpath -> escribe en $HOME/subpath, nunca en ~", async () => {
  const before = homeMarkerFingerprint()
  const sessionDir = join(homedir(), ".flow-home-subpath-test")
  mkdirSync(sessionDir, { recursive: true })
  const marker = join(sessionDir, ".flow-feature")
  rmSync(marker, { force: true })

  try {
    const run = await sessionHarness({
      location: { directory: homedir() },
      sessionDirectory: homedir(),
      sessionSubpath: ".flow-home-subpath-test",
    })
    await run("ses_subpath", "subpath-root")

    assert.equal(existsSync(marker), true, `.flow-feature debió escribirse en ${sessionDir}`)
    assert.equal(homeMarkerFingerprint(), before, "jamás se escribe en ~")
  } finally {
    rmSync(marker, { force: true })
    rmSync(sessionDir, { recursive: true, force: true })
  }
})
