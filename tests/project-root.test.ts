import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { resolveProjectRoot } from "../src/index.ts"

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
