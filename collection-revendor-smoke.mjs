#!/usr/bin/env node
/**
 * Ejercita `collection-revendor.mjs` sin red ni credenciales: un servidor en
 * 127.0.0.1 hace de celda. Cubre lo que el lanzador promete antes de escribir
 * nada (`--dry-run`): bajar, validar la forma, decir si cambia, no imprimir
 * nunca el origen, y el barrido que copia del job `secretos`.
 *
 * No corre la parte que escribe: esa ejecuta los demás smokes, y este smoke es
 * uno de ellos.
 *
 *   node collection-revendor-smoke.mjs
 */
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { barrerSecretos, ocultar, parseArgs, patronesDeSecretos, revendorar } from "./collection-revendor.mjs";

const COLECCION = readFileSync(fileURLToPath(new URL("./collection/sequentia-api.postman_collection.json", import.meta.url)), "utf8");
const ENTORNO = readFileSync(fileURLToPath(new URL("./collection/sequentia.postman_environment.json", import.meta.url)), "utf8");
const CI = readFileSync(fileURLToPath(new URL("./.github/workflows/ci.yml", import.meta.url)), "utf8");

let fallos = 0;
const ok = (titulo, cond, detalle = "") => {
  if (cond) console.log(`✔ ${titulo}`);
  else {
    fallos++;
    console.error(`✘ ${titulo}${detalle ? `\n    ${detalle}` : ""}`);
  }
};

/** Una celda de mentira: `rutas` mapea path → [status, cuerpo]. */
async function celda(rutas, fn) {
  const server = createServer((req, res) => {
    const [status, cuerpo] = rutas[req.url] ?? [404, "{}"];
    res.writeHead(status, { "content-type": "application/json" });
    res.end(cuerpo);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origen = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(origen);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const sanas = (col = COLECCION, ent = ENTORNO) => ({
  "/.well-known/postman-collection.json": [200, col],
  "/.well-known/postman-environment.json": [200, ent],
});

async function dryRun(rutas) {
  return celda(rutas, async (origen) => {
    const lineas = [];
    try {
      const r = await revendorar({ dryRun: true, url: origen }, { log: (l) => lineas.push(l) });
      return { r, salida: lineas.join("\n"), origen };
    } catch (err) {
      return { err, salida: `${lineas.join("\n")}\n${err.message}`, origen };
    }
  });
}

// La copia del repo servida tal cual: nada que vendorar.
{
  const { r, salida, origen } = await dryRun(sanas());
  ok("misma colección → sin cambios", r && r.cambios.length === 0 && r.escrito === false, salida);
  ok("la salida nunca trae el origen", !salida.includes(origen) && salida.includes("<origen de la celda>"), salida);
}

// La celda sirve otra versión: lo dice y no escribe.
{
  const mutada = JSON.parse(COLECCION);
  mutada.item.pop();
  const { r, salida } = await dryRun(sanas(JSON.stringify(mutada)));
  ok("colección distinta → «Cambia: colección»", r && r.cambios.join() === "colección" && /Cambia: colección/.test(salida), salida);
}

// Forma inesperada: para antes de escribir.
{
  const { err } = await dryRun(sanas(JSON.stringify({ hola: 1 })));
  ok("colección sin info/item → sale con 1", err?.codigo === 1 && /info\.name/.test(err.message), err?.message);
}

// La celda no tiene el artefacto.
{
  const { err, salida, origen } = await dryRun({});
  ok("404 → sale con 1 y no imprime el origen", err?.codigo === 1 && /404/.test(err.message) && !salida.includes(origen), salida);
}

// La celda no responde: es transporte.
{
  const lineas = [];
  let err;
  try {
    await revendorar({ dryRun: true, url: "http://127.0.0.1:1" }, { log: (l) => lineas.push(l) });
  } catch (e) {
    err = e;
  }
  ok("celda caída → sale con 3", err?.codigo === 3, err?.message);
}

// Uso.
{
  const lanza = (argv) => {
    try {
      parseArgs(argv);
      return null;
    } catch (e) {
      return e.codigo;
    }
  };
  ok("flag desconocido → 2", lanza(["--yes"]) === 2);
  ok("--api-url sin valor → 2", lanza(["--api-url"]) === 2);
  ok("--api-url=x se acepta", parseArgs(["--api-url=https://x.example", "--dry-run"]).url === "https://x.example");
  let err;
  try {
    await revendorar({ dryRun: true, url: "https://x.example/otra/ruta" }, { log: () => {} });
  } catch (e) {
    err = e;
  }
  ok("--api-url con ruta → 2", err?.codigo === 2, err?.message);
}

// El barrido usa los patrones del CI y encuentra lo que el CI encontraría.
{
  const patrones = patronesDeSecretos(CI);
  ok("los patrones salen de ci.yml (4)", patrones.length === 4, String(patrones.length));
  const dir = mkdtempSync(join(tmpdir(), "sq-test-revendor-smoke-"));
  try {
    const limpio = join(dir, "limpio.txt");
    const sucio = join(dir, "sucio.txt");
    writeFileSync(limpio, "nada que ver acá\n");
    writeFileSync(sucio, `linea 1\nPMAK-${"a".repeat(24)}\n`);
    const h = barrerSecretos(patrones, [limpio, sucio]);
    ok("el barrido marca la línea con la key", h.length === 1 && h[0].endsWith(":2"), h.join(", "));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  ok("ocultar() reemplaza todas las apariciones", ocultar("a https://h.example b https://h.example", "https://h.example") === "a <origen de la celda> b <origen de la celda>");
}

if (fallos) {
  console.error(`\n${fallos} comprobación(es) en rojo.`);
  process.exit(1);
}
console.log("\ncollection-revendor: todo en verde.");
