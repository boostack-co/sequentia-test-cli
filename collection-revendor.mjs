#!/usr/bin/env node
/**
 * Lanzador del revendorado: baja la colección y el entorno de la celda y deja
 * el árbol listo para el PR, con las mismas comprobaciones que pide
 * `collection/PUBLISHING.md` («Revendorar para un release»). Si algo difiere,
 * manda ese documento.
 *
 *   1. Baja `/.well-known/postman-collection.json` y `-environment.json` del
 *      origen de la celda y comprueba que sean JSON con la forma esperada.
 *   2. Los escribe en `collection/` tal como llegaron (lo que se revisa en el
 *      PR es el diff generado, no uno reescrito acá).
 *   3. Corre la sintaxis de todos los `.mjs` y los seis smokes del CI.
 *   4. Corre `api collection --check` contra la misma celda.
 *   5. Barre el árbol con los patrones del job `secretos` de `ci.yml`.
 *
 * `--dry-run` hace solo el 1 y dice si los ficheros cambiarían, sin escribir.
 *
 * **El origen sale de la config del CLI**, igual que en `api collection
 * --check`: `--api-url`, o `SQ_TEST_API_URL` del entorno o del `.env`. Nunca se
 * imprime: la salida dice `<origen de la celda>`, así que se puede pegar en el
 * PR tal cual. Ningún host de celda queda escrito en el repo.
 *
 * Sin dependencias. No viaja en el paquete de npm: es para quien mantiene el
 * repo.
 *
 *   node collection-revendor.mjs [--dry-run] [--api-url <origen>]
 *
 * Sale con 0 si todo quedó en verde, 1 si algo falló (smoke, deriva, secreto),
 * 2 por un problema de uso y 3 si la celda no respondió.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { COLLECTION_PATH, resolveApiConfig } from "./commands.mjs";
import { EXIT_OK, EXIT_TOOL_ERROR, EXIT_TRANSPORT, EXIT_USAGE } from "./errores.mjs";
import { describirFalloFetch } from "./http-comun.mjs";

const RAIZ = fileURLToPath(new URL(".", import.meta.url));
const ENVIRONMENT_PATH = "/.well-known/postman-environment.json";
const DESTINOS = {
  coleccion: join(RAIZ, "collection", "sequentia-api.postman_collection.json"),
  entorno: join(RAIZ, "collection", "sequentia.postman_environment.json"),
};
/** Los smokes del CI, en el mismo orden que AGENTS.md. */
export const SMOKES = ["doctor-smoke.mjs", "commands-smoke.mjs", "agent-smoke.mjs", "collection-lint.mjs", "collection-sync-smoke.mjs", "loop-smoke.mjs", "collection-revendor-smoke.mjs"];
const MARCADOR = "<origen de la celda>";
const TIMEOUT_MS = 30_000;

class Fallo extends Error {
  constructor(mensaje, codigo) {
    super(mensaje);
    this.codigo = codigo;
  }
}

export function parseArgs(argv) {
  const out = { dryRun: false, url: undefined, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") out.dryRun = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--api-url") {
      const v = argv[++i];
      if (!v || v.startsWith("--")) throw new Fallo("--api-url necesita el origen de la celda", EXIT_USAGE);
      out.url = v;
    } else if (a.startsWith("--api-url=")) out.url = a.slice(10);
    else throw new Fallo(`argumento desconocido: ${a}`, EXIT_USAGE);
  }
  return out;
}

/** Quita el origen de cualquier texto antes de imprimirlo. */
export function ocultar(texto, origen) {
  return origen ? String(texto).split(origen).join(MARCADOR) : String(texto);
}

/**
 * Lee los patrones del job `secretos` de `ci.yml` en vez de copiarlos: así no
 * pueden derivar del CI que hacen cumplir.
 */
export function patronesDeSecretos(ciYml) {
  const bloque = ciYml.match(/patrones=\(([\s\S]*?)\)\s*\n/);
  if (!bloque) throw new Fallo("no encontré la lista `patrones=(…)` en .github/workflows/ci.yml", EXIT_TOOL_ERROR);
  const patrones = [...bloque[1].matchAll(/'([^']+)'/g)].map((m) => new RegExp(m[1]));
  if (!patrones.length) throw new Fallo("la lista de patrones de `secretos` está vacía", EXIT_TOOL_ERROR);
  return patrones;
}

/** Archivos de texto del árbol, sin `.git` ni dependencias, como el `grep -rI` del CI. */
function archivosDelArbol(dir = RAIZ) {
  const out = [];
  for (const nombre of readdirSync(dir)) {
    if (nombre === ".git" || nombre === "node_modules") continue;
    const ruta = join(dir, nombre);
    const st = statSync(ruta);
    if (st.isDirectory()) out.push(...archivosDelArbol(ruta));
    else if (st.isFile()) out.push(ruta);
  }
  return out;
}

export function barrerSecretos(patrones, archivos) {
  const hallazgos = [];
  for (const ruta of archivos) {
    const buf = readFileSync(ruta);
    if (buf.includes(0)) continue; // binario: el CI usa -I
    const lineas = buf.toString("utf8").split("\n");
    lineas.forEach((linea, i) => {
      for (const p of patrones) if (p.test(linea)) hallazgos.push(`${ruta.slice(RAIZ.length)}:${i + 1}`);
    });
  }
  return hallazgos;
}

/** Comprueba la forma mínima de lo que bajó, antes de escribir nada. */
export function validarForma(coleccion, entorno) {
  if (!coleccion?.info?.name || !Array.isArray(coleccion.item)) throw new Fallo("la colección que sirvió la celda no tiene `info.name` ni `item`", EXIT_TOOL_ERROR);
  if (!entorno?.name || !Array.isArray(entorno.values)) throw new Fallo("el entorno que sirvió la celda no tiene `name` ni `values`", EXIT_TOOL_ERROR);
}

async function bajar(url, origen, fetchImpl) {
  let res;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new Fallo(`la celda no respondió en ${ocultar(url, origen)}: ${ocultar(describirFalloFetch(err, TIMEOUT_MS), origen)}`, EXIT_TRANSPORT);
  }
  const texto = await res.text();
  if (!res.ok) throw new Fallo(`${ocultar(url, origen)} respondió ${res.status}`, EXIT_TOOL_ERROR);
  try {
    return { texto, json: JSON.parse(texto) };
  } catch {
    throw new Fallo(`${ocultar(url, origen)} no devolvió JSON`, EXIT_TOOL_ERROR);
  }
}

function leerSiExiste(ruta) {
  try {
    return readFileSync(ruta, "utf8");
  } catch {
    return null;
  }
}

function correr(args, env, origen) {
  const r = spawnSync(process.execPath, args, { cwd: RAIZ, env, encoding: "utf8" });
  const salida = ocultar(`${r.stdout ?? ""}${r.stderr ?? ""}`, origen).trim();
  return { ok: r.status === 0, salida, codigo: r.status };
}

export async function revendorar(opts, { fetch: fetchImpl = globalThis.fetch, log = console.log, env = process.env, escribir = writeFileSync } = {}) {
  let origen;
  if (opts.url) {
    origen = opts.url.trim().replace(/\/+$/, "").replace(/\/api\/v1$/, "");
    if (!/^https?:\/\/[^/]+$/.test(origen)) throw new Fallo("--api-url tiene que ser el origen de la celda (https://host, sin ruta)", EXIT_USAGE);
  } else {
    try {
      origen = resolveApiConfig({}, { requireToken: false }).apiUrl;
    } catch (err) {
      throw new Fallo(err.message, EXIT_USAGE);
    }
  }

  // 1. Bajar y validar.
  const col = await bajar(`${origen}${COLLECTION_PATH}`, origen, fetchImpl);
  const ent = await bajar(`${origen}${ENVIRONMENT_PATH}`, origen, fetchImpl);
  validarForma(col.json, ent.json);
  const cambios = [];
  if (leerSiExiste(DESTINOS.coleccion) !== col.texto) cambios.push("colección");
  if (leerSiExiste(DESTINOS.entorno) !== ent.texto) cambios.push("entorno");
  log(`Celda: ${MARCADOR}`);
  log(`Bajados: «${col.json.info.name}» y «${ent.json.name}».`);
  log(cambios.length ? `Cambia: ${cambios.join(" y ")}.` : "Sin cambios: la copia del repo ya es la que sirve la celda.");

  if (opts.dryRun) {
    log("--dry-run: no se escribió nada.");
    return { cambios, escrito: false };
  }

  // 2. Escribir tal como llegó.
  escribir(DESTINOS.coleccion, col.texto);
  escribir(DESTINOS.entorno, ent.texto);

  // 3. Sintaxis y smokes, sin la celda en el entorno: corren offline como en el CI.
  const fallos = [];
  for (const f of readdirSync(RAIZ).filter((n) => n.endsWith(".mjs")).sort()) {
    const r = correr(["--check", f], env, origen);
    if (!r.ok) fallos.push(`sintaxis de ${f}:\n${r.salida}`);
  }
  log(fallos.length ? "✘ Sintaxis" : "✔ Sintaxis de todos los .mjs");
  let cuentas = null;
  for (const smoke of SMOKES) {
    const r = correr([smoke], env, origen);
    if (smoke === "collection-lint.mjs") cuentas = r.salida.split("\n").find((l) => /peticiones/.test(l)) ?? null;
    if (r.ok) log(`✔ ${smoke}`);
    else {
      log(`✘ ${smoke}`);
      fallos.push(`${smoke} (salió con ${r.codigo}):\n${r.salida}`);
    }
  }

  // 4. Sin deriva contra la misma celda.
  const check = correr(["sq-test.mjs", "api", "collection", "--check"], { ...env, SQ_TEST_API_URL: origen, SQ_TEST_COLLECTION_URL: "" }, origen);
  log(check.ok ? "✔ api collection --check: sin deriva" : "✘ api collection --check");
  if (!check.ok) fallos.push(`api collection --check (salió con ${check.codigo}):\n${check.salida}`);

  // 5. El barrido de `secretos`.
  const hallazgos = barrerSecretos(patronesDeSecretos(readFileSync(join(RAIZ, ".github", "workflows", "ci.yml"), "utf8")), archivosDelArbol());
  log(hallazgos.length ? "✘ Barrido de secretos" : "✔ Barrido de secretos: vacío");
  if (hallazgos.length) fallos.push(`posible credencial u host de celda en:\n  ${hallazgos.join("\n  ")}`);

  if (cuentas) log(`\nCatálogo: ${cuentas}`);
  if (fallos.length) throw new Fallo(`${fallos.length} comprobación(es) en rojo:\n\n${fallos.join("\n\n")}`, EXIT_TOOL_ERROR);
  log(
    cambios.length
      ? "\nListo para el PR contra `dev`: sumá la entrada en `## [Sin publicar]` del CHANGELOG (y `collection/README.md` si cambiaron carpetas, nombres, escrituras o créditos)."
      : "\nNada que vendorar: el árbol ya coincide con la celda.",
  );
  return { cambios, escrito: true, cuentas };
}

const AYUDA = `Uso: node collection-revendor.mjs [--dry-run] [--api-url <origen>]
El origen sale de --api-url o de SQ_TEST_API_URL (entorno o .env). Procedimiento: collection/PUBLISHING.md`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) console.log(AYUDA);
    else await revendorar(opts);
    process.exitCode = EXIT_OK;
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exitCode = err instanceof Fallo ? err.codigo : EXIT_TOOL_ERROR;
  }
}
