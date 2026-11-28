# Changelog

## v0.4.0

- Entrega visual diferida hasta el montaje de la ruta de sesión (`pendingBySession` + `isSessionMounted` en
  `src/tui.ts`, `sessionID` en `FeedbackPayload`) para que los comandos sin transición (`status`, `help`, `map`,
  `off`) muestren su modal al primer mensaje en sesiones creadas desde cero (`+ New session`).
- Unificación de `display: "dialog"` (`ui.dialog.alert`) para todos los comandos sin transición (`help`, `map`,
  `status`, `off`, `bad-gate`), manteniendo toast no bloqueante en las transiciones (`start`, `gate`, `next`,
  `back`, `resume`, `rename`).
- Documentación en `README.md` de las superficies críticas acopladas a OpenCode 2.4.2 y el runbook de
  mantenimiento ante actualizaciones.

## 0.3.0

- Las secciones 1-4 nombran el artefacto que cierra cada una (`understanding.md`, `glossary.md`,
  `design.md`) con su ruta bajo `.scratch/<feature>/`: antes no lo decían, así que el modelo no
  escribía nada y `resume` siempre caía a la fase 1 repitiendo el grilling. La fase 1 fija ahora
  sus seis reglas (explorar antes de preguntar, una pregunta por turno con recomendación, sin
  código, artefacto con ruta, slug descriptivo si es provisional, esperar `/flow next` del usuario)
  en vez de delegarlas en la skill `grilling`, que puede no existir en el host.
- El contrato se inyecta con `<feature>` YA RESUELTO al slug concreto (`scopeToFeature`): las rutas
  son ejecutables por el modelo. `<slug>` sigue siendo sintaxis de comando y no se toca.
- Presupuesto re-medido: máximo 6689 bytes en fase 1 (antes 6330 en la 5); el test nombra la
  fase más cara e imprime la tabla por fase al fallar. El suelo del margen es de 150 B (no un
  rango cerrado): recortar el contrato es una mejora y no debe romper el test.
- Quitar el ciclo `phases.ts` -> `gate.ts` -> `phases.ts` que introdujo `artifactPaths` en el
  brief: la función se movió a `phases.ts` (no toca disco, produce texto) y `gate.ts` la importa.
- El presupuesto se mide con el slug más largo posible (60 caracteres, el corte de `baseSlug`) y
  no con `abc`: `<feature>` se repite muchas veces y el tamaño real lo paga el modelo.
- Recorte del bloque común (lo útil para mantenedores pasa a README): fuera las reglas de silencio,
  «el contrato activo es este archivo», la nota sobre hooks no disponibles y la de coherencia con
  `phases.ts`. Tabla del mapa con nombres sueltos + nota de la ruta, en vez de repetir
  `.scratch/<feature>/` diez veces. Máximo 6389 B en fase 1 con slug de 60.
- Contradicciones corregidas: el checkpoint pasa a «Formato del checkpoint (fase 1)» (se entrega
  cuando no quedan dudas, se escribe en `understanding.md` y se aprueba con `/flow next`); fuera
  «Pasar a build es la aprobación», que lo hacía un entregable de Plan y chocaba con la fase 1.
  La fase 7 dice que los tickets sólo se exigen si se optó por ellos (el camino tdd no los pide).
- Fase 2: las ADR cortas van en una sección «Decisiones» de `glossary.md` salvo que `docs/adr/`
  ya existiera; se elimina el «propón el contenido», que dejaba el destino sin decidir.
- P2: la deducción sólo mira `.scratch/<feature>/`. Antes `CONTEXT.md`/`GLOSSARY.md` de la raíz
  deducían la fase 3 en una feature nueva, dando por aprobado un vocabulario que nadie aprobó.
- P2: el mensaje de `resume` avisa de que existir no implica estar aprobado y remite a
  `/flow back`. Los tickets de `issues/` ignoran vacíos, dotfiles y `README.md`.
- P3: con el flow activo, un texto no reconocido daba por descripción y podía ARRANCAR OTRA
  FEATURE encima de la que estaba en curso. Ahora `parseCommand(text, { active })` da ayuda con
  sugerencia por distancia de edición <= 2, normalizando mayúsculas y acentos. La rama de ayuda
  no escribe estado ni toca `entry.put/remove`.
- P4: `/flow <descripción>` conserva el tema original (`Parsed.start.topic`, recortado a 500) en
  `FlowState.topic` y lo muestra como "Tema inicial del usuario" al arrancar, al retomar con
  `/flow resume`, en `/flow status` y en el addendum de compactación.
- P5: una única constante `MAX_SLUG = 60` en `slug.ts`, consumida por `slugify`, `isValidSlug`,
  `readFeatureMarker` (que delega en `isValidSlug`), `withCollisionSuffix` y los mensajes de ayuda.
  El sufijo de colisión recorta la base antes de añadirse; los reservados de Windows se normalizan,
  truncan y DESPUÉS se prefijan.
### Limitación conocida
- El bloque común se inyecta en TODA petición activa, así que la escalera de verificación y las
  escaladas (que aplican sobre todo desde la fase 7) se pagan también en las fases 1-4. Se acepta
  a cambio de reglas críticas presentes siempre; no se ha optimizado por fase.

Reescritura del contrato por secciones, gate por rutas, comandos de reanudación y puerta 7 con
tickets (A2 + A10 + Gate B + C1/C2/C7). Etiqueta pendiente de la prueba manual en la TUI.

### Visibilidad del estado (medida, no inferida)
- Las respuestas de comando usan `synthetic` con `resume:false`: **0 tokens, 0 coste y 0 mensajes de
  asistente** medidos en un servidor 2.4.2 aislado (antes, con `delivery:"steer"`, 37-1359 tokens de
  entrada y 3-4 mensajes por `help`/`status`/`off`). El texto queda en la bandeja como `type:"synthetic"`.
- `instructions.entry` verificado de punta a punta: el entry `opencode-flow.state` aparece en
  `/flow start`, se refresca en cada cambio de estado (`next`/`back`/`rename`/`gate`/`resume`/
  auto-avance) y se borra en `/flow off`.

### Contrato (A2)
- `flow.md` ahora tiene un **bloque común** y una sección `## Fase N` por fase. En cada petición activa se
  inyectan el bloque común y **sólo** la sección de la fase actual, reconstruidos en cada request (lo inyectado
  en `event.system` no persiste en el historial).
- Presupuesto medido: máximo real 6330 bytes (fase 5); presupuesto **7000** bytes con test que falla si se supera.
- `options.path` manda: si el archivo no tiene secciones `## Fase N`, se inyecta completo como degradación y se
  avisa una vez. Si el contrato falta o está vacío, el plugin sigue funcionando con un brief mínimo derivado de
  `src/phases.ts`; el gate y las skills permanecen armados.
- Test de coherencia `flow.md` ↔ `src/phases.ts` (fases, nombre, skill, gate, cierre, tabla, artefactos).

### Gate (A10 + Gate B)
- **Gate B**, política por rutas:
  - fases 1-6: sólo `.scratch/<feature>/**`; fase 4 también `/tmp/opencode-proto-<feature>/**`.
  - fases 2-3: también `CONTEXT.md` y `docs/adr/**`, **sólo si existían al `/flow start`** (congelado en
    `state.allow`; no se abre a posteriori).
- fase 7+: código del proyecto exige `spec.md`. Los tickets se exigen **sólo si hubo compromiso**
    (`ticketsOpted`): recorrer la 6, cerrar `/flow gate tickets` o tener tickets en disco; `flow.md`
    admite implementar con `tdd`, y exigirlos sin compromiso inventaría una fase que nunca se recorrió.
- Endurecido:
  - `spec.md` vacío no cierra el gate.
  - tickets vacíos, ocultos, `README.md` o que no sean `.md` no cierran el gate.
  - contención real de rutas (`resolve` + `realpath` del ancestro): bloquea `..` y symlinks que escapan.
  - `apply_patch` es todo-o-nada sobre el whitelist.
  - `parseCommand` valida slug `[a-z0-9-]{1,60}` con error claro; rechaza `.` `/` `\` y fases fuera de 1-10.
  - `isState` valida `allow` como `string[]`.
- Versión del gate endurecida (antes 1, ahora 2) sin cambiar la forma del estado.

### Comandos y fases (C1, C2, C7)
- C1: `/flow <descripción>` deriva el slug con `slugify`; `/flow` sin argumentos usa `provisionalSlug(sessionID)`
  y marca `slugProvisional`, dejando el gate activo desde el primer turno.
- C2: `/flow next`, `/flow back [N]`, `/flow rename <slug>` (mueve `.scratch/<slug>/` si existe y no pisa),
  `/flow resume [slug]`.
- `flow.md` incluye la prosa de las fases 1-4: checkpoint de `grilling`, vocabulario/ADRs, diseño como deep module
  y prototipo desechable en `/tmp`.

### Visibilidad y reanudación (nuevo en esta revisión)
- `opencode-flow.state` publicado en `session.instructions.entry` en cada cambio de estado y eliminado en
  `/flow off`. Las respuestas de comando usan `session.synthetic` con `resume:false` (0 tokens, 0 coste,
  ver arriba), con caída a `session.prompt`. El render del entry en la TUI **sigue sin confirmar**
  (ver `PUBLISHING.md`).
- `.flow-feature` (`{ slug, createdAt }`) en la raíz: huella en disco para retomar sin storage.
  `deducePhase` deduce también las fases 1-4 por sus artefactos (`understanding.md` → 2,
  `glossary.md`/`GLOSSARY.md`/`CONTEXT.md` → 3, `design.md` → 4) y delega las 5-6 en `satisfied()`
  (una sola definición de "artefacto presente", incluye "no vacío").
- `/flow resume` explica la fase que deduce **y por qué** (`spec de .scratch/<feature>/`, etc.) y avisa
  de `/flow back` para corregir un borrador no aprobado. Si hay estado en storage, MANDA: la fase guardada
  no se sustituye por la deducida, y el mensaje lo dice.
- Puerta 7 con tickets: `ticketsOpted` (tri-estado) se activa al avanzar desde una 6 recorrida, al
  cerrar `/flow gate tickets` o al encontrar tickets en disco; al retomar ya en 6/7 sin tickets queda
  `false` (camino `tdd`) para que `/flow next` no exija lo que nunca se prometió. El gate de escritura
  y `/flow status` ahora CONSIDERAN el flag (antes el hook no lo pasaba y adoptarlo no endurecía nada).
- Tests de integración que ejercitan los **hooks registrados** (`execute.before`, comandos) contra un
  `ctx` falso: compromiso sin tickets bloquea `src/`, el auto-avance 6→7 por ticket persiste
  `ticketsOpted:true`, y `/flow status` coincide con el hook en ambos caminos. Al montarlo apareció el
  bug del mensaje `exige ; escríbelo` cuando faltaban sólo tickets: ahora nombra `spec` y/o `tickets`.
- `state.allow` se recalcula en `/flow start`, `/flow resume` y `/flow back`; queda fijo dentro de una
  ejecución.
- C7: el auto-avance por artefacto se anuncia con la fase anterior, la nueva y `/flow back`.

### Empaquetado (A9)
- `existing` se actualiza dentro del bucle de skills: ids repetidos no se registran dos veces.
- Frontmatter multilínea (`description: >-`, bloques `|`) en `SKILL.md`.
- Ids cedidos (skills del usuario que ganan sobre las empaquetadas) se registran en `skills-ceded`.
- `THIRD_PARTY_NOTICES.md` con la atribución MIT de `mattpocock/skills`.

### Limitaciones conocidas
- **Render del entry en la TUI sin verificar.** `session.instructions.entry` está verificado por API
  (aparece, se refresca, se borra) pero falta confirmar que la interfaz lo pinte. `resume:false` está
  medido: 0 tokens y 0 mensajes de asistente.
- **Sin dedup por marcador** entre `context` y `generate`: en 2.4.2 no co-disparan en la misma petición (verificado
  contra sus tipos); si un runtime futuro los disparara ambos, habría texto repetido, nunca estado corrupto.
  No hay marcador de deduplicación; se deja como limitación conocida.

## 0.3.11
- `subpath` en la raíz por sesión: un proyecto sin `.git` propio dentro de la carpeta Git de `~`
  (p. ej. `~/pruebas_opencode`) devuelve `Session.location.directory === $HOME`, así que v0.3.10 lo
  confundía con el fallback y volvía a escribir en `~`. `sessionDirectory()` reconstruye la raíz con
  el `subpath` top-level de `Session.Info` y `.flow-feature`/`.scratch/` caen en el subdirectorio.
- Desempaquetado `{ data }`: el SDK envuelve la respuesta de `session.get` (medido en 2.4.2 vía
  `GET /api/session/<id>`). Sin desenvolverlo, `location.directory` no se veía y siempre se caía al
  fallback. El helper acepta también la forma plana, para no romper mocks ni runtimes viejos.
- Sin duplicar: hay sesiones cuyo `location.directory` YA incluye el `subpath` (medido:
  `subpath: "skills"` con `directory: /home/joshua/skills/skills`). Si el directorio termina ya en el
  subpath se respeta; concatenar a ciegas daría `.../skills/skills/skills`.
- TUI "+ New session": `ctx.client.session.create` recibe `{ location: { directory: process.cwd() } }`.
  `SessionCreateInput` (2.4.2) ignora un `directory` plano, así que la sesión nacía en el directorio
  del SERVIDOR (`$HOME`) — de ahí las sesiones ancladas en `~`. Ahora nace en el cwd del cliente TUI.
- Tests: 5 unitarios sobre `sessionDirectory` (sobre `{ data }`, forma plana, ya-incluido, subpath
  inválido, sin directorio) + 1 end-to-end con `location.directory === $HOME` y `subpath`, verificando
  el marcador en el subdirectorio. Los tests "nunca ~" comparan una huella del `.flow-feature` de `~`
  en vez de exigir que esté limpio: un residuo del bug ya no los hace fallar en falso.

## 0.3.10
- Raíz POR SESIÓN: `ctx.location` es el directorio global con el que arrancó el servidor (normalmente
  `$HOME`), pero el proyecto real vive en `Session.Info.location.directory`. `resolveSessionRoot(sessionID)`
  consulta `ctx.session.get({ sessionID })` y usa ese directorio; `.flow-feature` y `.scratch/` dejan de
  escribirse en la raíz global cuando la sesión pertenece a otro proyecto.
- Se mantiene la protección contra `$HOME`: una sesión anclada en `~` cae al fallback, igual que cuando
  `project.directory` es el `.git` global de casa. El fallback también cubre `ctx.session.get` ausente
  (mocks de tests) o que no devuelve `location.directory`, sin romper runtimes ni tests viejos.
- Test end-to-end con `ctx.location = { directory: homedir() }` y `session.get` devolviendo
  `/tmp/pruebas_opencode`: verifica que `.flow-feature` se escribe ahí y nunca en `~`.

## 0.3.9
- Raíz del proyecto: `projectRoot` sale ahora de `resolveProjectRoot(ctx.location)`. En un repo Git
  real manda `project.directory` (el workspace puede ser un subdirectorio como `src/`), pero si
  `project.directory` es `$HOME` —una carpeta suelta con dotfiles Git en casa— se usa el directorio
  de trabajo: `.flow-feature` y `.scratch/` jamás se escriben en `~`.
- La comparación con `$HOME` va normalizada (`resolve()`), así da igual que el host entregue la ruta
  con barra final. Test unitario del caso `project.directory === homedir()` + `directory: /tmp/prueba`
  y del repo real con workspace en subcarpeta.
- `.gitignore` cubre los artefactos de ejecución `.flow-feature` y `.scratch/`.

## 0.3.8
- `help()` pasa a formato tabular: un subcomando por línea (uso alineado + descripción corta), sin
  líneas en blanco, 16 líneas (19 con el aviso de otra feature), máximo 48/52 caracteres. La ayuda
  entera cabe en el modal de la TUI sin cortarse.
- `phaseMap()` imprime una línea por fase (`N Nombre · skill → artefacto`) más `  gate: <nombre>` en
  las seis fases con gate, con cabecera de rutas: 17 líneas y máximo 49 caracteres, sin líneas en
  blanco entre fases. El artefacto sale de un campo corto nuevo por fase (`Phase.map`), no de parsear
  la prosa `closes` (que sigue intacta para el contrato y `phaseBrief`); la skill larga de la fase 7
  se recorta a `implement-spec` sólo en el mapa y sigue completa en `phaseBrief`.
- Guardarraíl: ningún test deja pasar una salida de más de 54 caracteres, más de 20 líneas o con
  líneas en blanco.
## 0.3.7
- `/flow` sin argumentos arranca el pipeline en fase 1 (slug provisional `flow-<sesión>`) en vez de
  mostrar la ayuda: el texto viaja vacío y `parseCommand("")` ya lo interpreta como arranque.
- Al crear la sesión desde `+ New session`, la TUI espera ~80 ms tras `router.navigate(...)` antes de
  despachar el comando, para que la vista esté montada y el turno del asistente arranque de inmediato.
- Ayuda y mapa de fases renderizados en líneas de 54 caracteres como máximo (subcomando en una línea
  y descripción sangrada debajo), para que el diálogo de la TUI no los corte al leer.
## 0.3.6
- Los comandos de transición (`start`, `next`, `back`, `gate`, `resume`) despachan vía `session.prompt` con `resume: true` para iniciar de inmediato el turno del asistente en la fase activa, manteniendo `synthetic` a 0 tokens para `status`, `map`, `help`, `off` y `rename`.

## 0.3.5
- Soporte para `/flow <descripción|slug>` de 1+ palabras y `/flow start <descripción>` sin falsos positivos de typo.

## 0.3.4
- Registra el entrypoint TUI con `define()` oficial de `@opencode/plugin/tui` para que OpenCode cargue `role=tui` junto al servidor.
- Vigila el canal IPC efímero en `tmpdir()` de forma independiente al `sessionID` previo, permitiendo feedback visual inmediato (toast/dialog) desde el primer comando incluso en la pantalla *New session*.

## 0.3.3
- Añade entrypoint TUI (`./tui` -> `src/tui.ts`) con feedback visual inmediato desde el primer comando (`toast` para confirmaciones y `status`/`off`/`rename`, y `dialog` legible para `/flow map` y `/flow help` con 0 tokens).
- Registra en la paleta y autocompletado TUI todos los subcomandos de `/flow` (`start`, `status`, `map`, `gate`, `next`, `back`, `rename`, `resume`, `off`, `help`) con título y descripción.
- Mantiene `resume: true` únicamente en comandos de arranque/transición (`start`, `resume`, `gate`, `next`, `back`) y `0 tokens` (`resume: false`) en `status`, `map`, `help`, `off` y `rename`.

## 0.3.2
- Arranque y avance en un solo turno (`resume: true`) para `/flow <slug>`, `/flow start`, `/flow resume`, `/flow gate`, `/flow next` y `/flow back`, evitando que la TUI quede esperando un segundo mensaje del usuario.
- Mantiene `resume: false` (0 tokens) para consultas y paradas (`/flow status`, `/flow map`, `/flow help`, `/flow off`, `/flow rename`).
- Habilita invocación directa por el modelo en los skills empaquetados `to-spec`, `to-tickets` e `implement-spec`.

## 0.3.1
- Subcomando `/flow map` para imprimir la tabla de 10 fases sin alterar el estado.
- Evita que cerrar un gate anterior (`/flow gate <anterior>`) retroceda la fase actual (`Math.max`).
- Recorte de secciones no aplicables del bloque común en fases tempranas (`MEASURED_MAX_BYTES` baja de `6406` a `5891` bytes).
- Deduplicación de inyecciones por cierre de gate en un mismo turno mediante `WeakSet`.
- Desacoplamiento de skills empaquetadas (`to-spec`, `to-tickets`, `implement-spec`, `code-review`) con rutas `.scratch/<feature>/` y paso explícito de fixed point (`BASE_SHA`).

## 0.2.0

- Estado por sesión con resolución de dueño para subagentes (A3): lectura sube por `parentID`, escritura al
  `ownerID`.
- Auto-avance monótono e idempotente por artefacto (A5).
- Log silencioso: un fallo se registra una vez, nunca por turno (A0/A4).
- Contrato de compactación con fase, gate y permiso de escritura (A1/A7/A8).
- Skills empaquetadas registradas en memoria, sólo si faltan (ver README).
- Gate declarativo para fases sin artefacto verificable.

## 0.1.0

- Mapa de fases, tres gates y checkpoint inyectados en `context`/`generate`.
- `/flow`, `/flow start`, `/flow status`, `/flow gate`, `/flow off`.
