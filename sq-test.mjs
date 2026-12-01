#!/usr/bin/env node
/**
 * sq-test — frente de línea de comandos del Test de Integraciones SEQUENTIA.
 *
 *   node sq-test.mjs                  # sin argumentos abre el menú interactivo
 *   node sq-test.mjs list-kbs
 *   node sq-test.mjs query-kb --kb devops-arquitectura --q "..." --mode fast
 *   node sq-test.mjs call search_articles '{"knowledgeBaseId":"...","query":"..."}'
 *   node sq-test.mjs api health      # el otro carril: REST /api/v1, otro host
 *
 * El catálogo de comandos vive en commands.mjs, compartido con el menú.
 * Ver README.md. Exit codes: 0 ok · 1 la herramienta devolvió isError ·
 * 2 error de uso/config · 3 transporte, auth o rate limit.
 */

import { stdin, stdout } from "node:process";
import { SequentiaMcpClient, McpToolError } from "./mcp-client.mjs";
import { SequentiaApiClient } from "./api-client.mjs";
import { diagnosticar, formatearInforme } from "./doctor.mjs";
import { CACHE_FILE, catalogoDe, comparar, formatearDerivas, guardarCache, traerPublicada } from "./collection-sync.mjs";
import { EXIT_OK, EXIT_TOOL_ERROR, EXIT_TRANSPORT, EXIT_USAGE, describirError } from "./errores.mjs";
import {
  MANAGED_MAX_RESULTS,
  MAX_SEND_RISK,
  valorSeguroParaComando,
  resolveLlmConfig,
  correrBucle,
  decisionDe,
  narrar,
} from "./loop.mjs";
import {
  AGENT_COMMANDS,
  RETRIEVAL_TTL_MS,
  RETRIEVE_MAX_RESULTS,
  agentNecesitaConfirmacion,
  claveIdempotencia,
  recordarRetrieval,
} from "./agent.mjs";
import {
  VARIABLES_RESERVADAS,
  buscarPeticion,
  cargarCatalogo,
  efectosDe,
  fraseDeEfecto,
  necesitaConfirmacion,
  resolverPeticion,
  variablesNoUsadas,
} from "./catalog.mjs";
import { mkdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
  API_URL_KEY,
  COMMANDS,
  DEFAULT_URL,
  PLACEHOLDER_KB_ID,
  SIDE_EFFECT_TOOLS,
  TOKEN_KEY,
  USER_ENV_FILE,
  UsageError,
  buildCommandLine,
  esUuid,
  formatMs,
  intInRange,
  invocationPrefix,
  loadDotenv,
  plantillaEnv,
  printPretty,
  printTable,
  resolveApiConfig,
  resolveCollectionUrl,
  resolveConfig,
  required,
  resolveKbId,
  resolveKbIdApi,
  resolverKbsDeFlags,
} from "./commands.mjs";

// ---------------------------------------------------------------------------
// Parser de argumentos
// ---------------------------------------------------------------------------
/**
 * Todo lo que el PARSER trata como booleano, de los dos carriles. Es solo la
 * forma (`--x`, `--x=true`); qué comando acepta cuál es otra lista, abajo.
 */
const BOOLEAN_FLAGS = new Set(["json", "raw", "verbose", "yes", "help", "check", "refresh", "no-generate", "managed", "show-evidence", "strict"]);

/**
 * Alias cortos. Son booleanos: nunca pueden ser el valor de otra opción.
 *
 * Va en un `Map` a propósito. Con un objeto común, `"toString" in SHORT_FLAGS`
 * da `true` por herencia del prototipo, así que un valor legítimo como
 * `--q toString` se rechazaba por "falta el valor".
 */
const SHORT_FLAGS = new Map([
  ["-h", "help"],
  ["-v", "verbose"],
]);

/**
 * Opciones que se pueden repetir y se acumulan en un array.
 *
 * Sin esto, `--var kb=X --var art=Y` guardaba solo la última: una opción
 * aceptada que no se usa, que es el fallo silencioso que el CLI rechaza en
 * todas partes. La lista es explícita a propósito — el resto de las opciones
 * sigue siendo de valor único, y repetir una es un error de uso.
 */
const REPEATABLE_FLAGS = new Set(["var"]);

/**
 * Opciones válidas en cualquier comando MCP. Las propias de cada uno van en
 * `opts`. Se enumera a mano y NO se deriva de `BOOLEAN_FLAGS`: derivarla hacía
 * que `list-kbs --managed` o `query-kb … --show-evidence` —booleanos del
 * carril API— se aceptaran en silencio y no hicieran nada, que es el fallo que
 * `assertKnownFlags` existe para rechazar.
 */
const GLOBAL_FLAGS = new Set(["json", "raw", "verbose", "yes", "help", "url", "token"]);

/**
 * Lo único que tiene sentido al abrir el menú. `--json`, `--raw` y `--yes` son
 * de una ejecución puntual: aceptarlos y no usarlos sería el mismo fallo
 * silencioso que ya cerramos para los flags mal escritos.
 */
const MENU_FLAGS = new Set(["url", "token", "verbose"]);

/**
 * Lo que tiene sentido en el carril API. Deliberadamente NO incluye `--url`,
 * que es el endpoint MCP, ni `--raw`, que es el sobre JSON-RPC: en REST el
 * cuerpo ES el payload y no hay sobre que mostrar. Aceptar cualquiera de los
 * dos sería el mismo fallo silencioso que ya cerramos para los flags mal
 * escritos, solo que peor: `--url` daría la impresión de estar apuntando a otra
 * celda cuando en realidad no se estaría usando.
 */
const API_FLAGS = new Set(["json", "verbose", "help", "api-url", "token"]);

/** Subcomandos del carril API. Crece de a una sesión de la épica por vez. */
const API_SUBCOMMANDS = {
  health: {
    help: "Comprueba que la celda responde. NO usa credencial: si falla, el problema es la URL.",
    opts: [],
    posicionales: 2,
  },
  list: {
    help: "Lista lo que declara la colección: scopes, qué escribe y qué cuesta. Con --verbose, sus variables.",
    opts: [],
    posicionales: 2,
  },
  doctor: {
    help: "Perfila la credencial: qué scopes tiene y dónde se consigue lo que falta.",
    opts: [],
    posicionales: 2,
  },
  collection: {
    help: "Contrasta la colección empaquetada con la publicada:  api collection --check [--refresh]",
    opts: ["check", "refresh"],
    posicionales: 2,
  },
  loop: {
    help: "El bucle: recuperar -> generar con TU modelo -> verificar -> decidir.  --kb \'<pregunta>\'",
    opts: ["kb", "max-results", "max-send-risk", "no-generate", "managed", "show-evidence", "llm-url", "llm-key", "llm-model"],
    // `api loop '<pregunta>'` son tres: comando, subcomando y pregunta.
    posicionales: 3,
  },
  run: {
    help: "Corre cualquier petición de la colección:  api run \'<nombre>\' [--var k=v] [--strict]",
    // `--yes` solo acá: es el único subcomando que puede disparar un efecto.
    // `--strict` convierte en error de uso el aviso de un `--var` que la
    // petición no usa (#71).
    opts: ["var", "yes", "strict"],
    // `api run <nombre>` son tres: el comando, el subcomando y la petición.
    posicionales: 3,
  },
};

/**
 * Rechaza opciones que el comando no conoce. Sin esto, un `--mdo precise` se
 * ignoraba en silencio y la consulta salía con el modo por default: el comando
 * terminaba con éxito y el resultado no era el que se pidió. En un banco de
 * pruebas eso invalida el experimento sin avisar.
 */
function assertKnownFlags(flags, allowed, commandName, globales = GLOBAL_FLAGS) {
  const known = new Set([...globales, ...allowed]);
  const unknown = Object.keys(flags).filter((f) => !known.has(f));
  if (unknown.length === 0) return;
  const sugerido = allowed.length
    ? ` Opciones de "${commandName}": ${allowed.map((o) => `--${o}`).join(", ")}.`
    : ` "${commandName}" acepta: ${[...globales].map((o) => `--${o}`).join(", ")}.`;
  throw new UsageError(`Opción desconocida: ${unknown.map((f) => `--${f}`).join(", ")}.${sugerido}`);
}

/**
 * Rechaza posicionales de más: es la contracara de `assertKnownFlags`. Sin
 * esto, `query-kb --kb X --q Y mode precise` consultaba con el modo por
 * default y salía con éxito — el mismo fallo silencioso, por el otro lado.
 */
function assertPositionals(positional, max, commandName, forma) {
  if (positional.length <= max) return;
  const sobran = positional.slice(max);
  throw new UsageError(`Sobran argumentos en "${commandName}": ${sobran.join(" ")}.\n  Forma esperada: ${forma}`);
}

/** ¿Este token es una opción y no el valor de la anterior? */
function looksLikeFlag(token) {
  return token.startsWith("--") || SHORT_FLAGS.has(token);
}

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  /** Guarda un valor, acumulando si la opción es de las que se repiten. */
  const guardar = (name, value) => {
    if (!REPEATABLE_FLAGS.has(name)) {
      flags[name] = value;
      return;
    }
    if (!Array.isArray(flags[name])) flags[name] = [];
    flags[name].push(value);
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];

    if (SHORT_FLAGS.has(arg)) {
      flags[SHORT_FLAGS.get(arg)] = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }

    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);

    // Los booleanos se resuelven ANTES de la forma `=`. Al revés (que era como
    // estaba), `--yes=false` dejaba el string "false" —que es verdadero— y
    // desactivaba la confirmación de las herramientas que cobran crédito.
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq === -1) {
        flags[name] = true;
        continue;
      }
      const v = arg.slice(eq + 1).toLowerCase();
      if (v !== "true" && v !== "false") {
        throw new UsageError(`--${name} es un flag booleano: usá --${name}, --${name}=true o --${name}=false (recibí "${arg.slice(eq + 1)}")`);
      }
      flags[name] = v === "true";
      continue;
    }

    if (eq !== -1) {
      guardar(name, arg.slice(eq + 1));
      continue;
    }

    // Cualquier opción que siga cuenta como valor faltante, incluidos los
    // alias cortos: en `--q -v`, tomar "-v" como la pregunta gastaría una
    // llamada real con un texto que nadie quiso preguntar.
    const next = argv[i + 1];
    if (next === undefined || looksLikeFlag(next)) {
      throw new UsageError(`La opción --${name} necesita un valor (si el valor empieza con "-", usá --${name}=<valor>)`);
    }
    guardar(name, next);
    i++;
  }
  return { flags, positional };
}

function usage() {
  // El ancho incluye los comandos del carril API: `api index-status` es más
  // largo que cualquier comando MCP, y calcularlo sin ellos desalinea la ayuda.
  const width = Math.max(
    ...Object.keys(COMMANDS).map((k) => k.length),
    ...[...Object.keys(API_SUBCOMMANDS), ...Object.keys(AGENT_COMMANDS)].map((k) => k.length + 4),
    "call <tool>".length,
    "tools".length,
  );
  const rows = Object.entries(COMMANDS).map(([name, cmd]) => `  ${name.padEnd(width)}  ${cmd.help}`);
  const apiRows = [
    ...Object.entries(API_SUBCOMMANDS).map(([name, sub]) => `  ${`api ${name}`.padEnd(width)}  ${sub.help}`),
    ...Object.entries(AGENT_COMMANDS).map(([name, sub]) => `  ${`api ${name}`.padEnd(width)}  ${sub.help}`),
  ];
  // La ayuda usa el mismo prefijo que los comandos impresos: instalado dice
  // `sq-test`, desde el repo dice `node sq-test.mjs`.
  const cmd = invocationPrefix();
  return `sq-test — Test de Integraciones SEQUENTIA

USO
  ${cmd}${" ".repeat(Math.max(1, 34 - cmd.length))}abre el menú interactivo
  ${cmd} [opciones globales] <comando> [opciones del comando]

COMANDOS (MCP)
${rows.join("\n")}
  ${"init".padEnd(width)}  Crea la configuración del usuario (~/.config/sq-test/.env).
  ${"tools".padEnd(width)}  Lista las herramientas que el servidor declara de verdad.
  ${"call <tool>".padEnd(width)}  Escotilla genérica: ${cmd} call <tool> '<json-args>'

COMANDOS (API REST)
${apiRows.join("\n")}

OPCIONES GLOBALES
  --url <url>     Endpoint MCP (default: ${DEFAULT_URL}).
  --token <tok>   API key de Sequentia; pisa la del .env.
  --json          Imprime el payload des-anidado en JSON (para jq).
  --raw           Imprime el sobre JSON-RPC completo (depurar transporte).
  --verbose, -v   Traza de sesión y rate limit por stderr.
  --yes           Confirma las herramientas con efectos secundarios.
  --help, -h      Esta ayuda.

OPCIONES DEL CARRIL API
  --api-url <url> Origen directo de la celda; pisa el ${API_URL_KEY} del .env.
  Los comandos "api" no aceptan --url (es el endpoint MCP) ni --raw (en REST
  el cuerpo es el payload: no hay sobre que mostrar).

NOTAS
  --kb acepta el UUID o el slug/nombre de la KB (se resuelve solo).
  La API key sale de ~/.config/sq-test/.env (SQ_TEST_TOKEN);
  creá ese archivo con  sq-test init  . También se leen ./.env y \$SQ_TEST_ENV_FILE.
  El carril API usa ${API_URL_KEY}: el origen DIRECTO de tu celda, que suele ser
  un host distinto del endpoint MCP.

EXIT CODES
  0 ok · 1 la herramienta devolvió isError · 2 uso/config · 3 transporte/auth`;
}

/**
 * `sq-test init` — crea la config del usuario. Es lo que vuelve usable una
 * instalación global: con `npm install -g` el paquete queda en node_modules,
 * que no es lugar para dejar un token ni sobrevive a una actualización.
 *
 * Nunca pisa un archivo existente: adentro hay un secreto.
 */
function comandoInit() {
  const { files } = loadDotenv();

  if (existsSync(USER_ENV_FILE)) {
    console.log(`Ya existe: ${USER_ENV_FILE}`);
    console.log("No lo toco (tiene tu token). Editalo a mano si querés cambiarlo.");
  } else {
    mkdirSync(dirname(USER_ENV_FILE), { recursive: true });
    writeFileSync(USER_ENV_FILE, plantillaEnv(), "utf8");
    console.log(`Creado: ${USER_ENV_FILE}`);
    console.log(`Editalo y poné tu API key de Sequentia en ${TOKEN_KEY}.`);
  }

  if (files.length) console.log(`\nArchivos de config que se están leyendo: ${files.join(", ")}`);
  console.log("\nDespués, para probar:  sq-test tools");
  return EXIT_OK;
}

/**
 * Convierte los `--var clave=valor` en un objeto.
 *
 * Rechaza las variables reservadas, y ese rechazo es la invariante del carril
 * llevada al borde del CLI: el host y el token salen de la config del usuario,
 * nunca de la colección **ni de la línea de comando disfrazada de variable**.
 * Sin esto, `--var baseUrl=https://otro` sería una forma de redirigir una API
 * key sin que se note en ningún lado.
 */
function parseVars(lista) {
  const out = {};
  for (const item of lista ?? []) {
    const texto = String(item);
    const eq = texto.indexOf("=");
    if (eq <= 0) {
      throw new UsageError(`--var espera clave=valor (recibí "${texto}")`);
    }
    const clave = texto.slice(0, eq).trim();
    if (VARIABLES_RESERVADAS.has(clave)) {
      throw new UsageError(
        `"${clave}" no se puede pasar con --var.\n` +
          `  El host sale de ${API_URL_KEY} o de --api-url, y el token de ${TOKEN_KEY} o de --token.\n` +
          `  Que no puedan venir de otro lado es lo que impide que una colección —o un comando pegado— ` +
          `mande tu API key a un servidor ajeno.`,
      );
    }
    out[clave] = texto.slice(eq + 1);
  }
  return out;
}

/**
 * El comando copiable para calificar la corrida despues.
 *
 * Es la tercera superficie de escapado, y la unica con **dos requisitos en
 * direcciones opuestas**: seguro de EJECUTAR (hay que citar) y seguro de
 * COPIAR (un caracter de control sobrevive al citado y luego hay que
 * escaparlo, con lo que el comando pegado llevaria un id distinto del real).
 *
 * No hay orden de las dos operaciones que arregle las dos cosas, asi que un
 * valor que no puede ser ambas se DECLINA: se dice cual se rechazo y por que.
 * Un comando que no reproduce la accion es peor que no imprimir ninguno.
 */
function comandoParaCalificar(retrievalId, kb) {
  const id = valorSeguroParaComando(retrievalId);
  const slug = valorSeguroParaComando(kb);
  const malo = !id.seguro ? ["retrievalId", id.motivo] : !slug.seguro ? ["kb", slug.motivo] : null;
  if (malo) {
    return (
      `\nNo imprimo el comando para calificar: el ${malo[0]} ${malo[1]}.\n` +
      "  Un comando que no reproduce la accion es peor que ninguno."
    );
  }
  const linea = buildCommandLine(
    "api feedback",
    { kb: slug.valor, rating: "helpful", "retrieval-id": id.valor },
    { needsYes: true },
  );
  return `\nPara calificar esta corrida:\n  ${linea}`;
}

/**
 * `sq-test api <subcomando>` — el carril REST.
 *
 * Va por su propio camino y no toca el cliente MCP: son transportes distintos,
 * contra hosts distintos, y `api health` ni siquiera necesita credencial. Meter
 * esto en el flujo de arriba obligaría a abrir una sesión MCP —gastando uno de
 * los cinco cupos de la credencial— para una petición que no la usa.
 *
 * `--kb` (y `--kbs`, y `--var kbId=`) aceptan el UUID o el slug, igual que el
 * carril MCP: el servidor resuelve `knowledgeBaseId` solo por id, así que el
 * slug se cambia acá contra `GET /knowledge-bases` antes de mandarlo. El
 * comando impreso conserva lo que se escribió.
 */
async function comandoApi(flags, positional) {
  const cmd = invocationPrefix();
  const disponibles = [...Object.keys(API_SUBCOMMANDS), ...Object.keys(AGENT_COMMANDS)];
  const sub = positional[1];

  if (!sub) {
    throw new UsageError(`Uso: ${cmd} api <subcomando>. Disponibles: ${disponibles.join(", ")}.`);
  }
  // Object.hasOwn por lo mismo que en el catálogo MCP: `api hasOwnProperty` no
  // debe resolver a la función heredada del prototipo.
  const esAgente = Object.hasOwn(AGENT_COMMANDS, sub);
  if (!esAgente && !Object.hasOwn(API_SUBCOMMANDS, sub)) {
    throw new UsageError(`Subcomando de api desconocido: "${sub}". Disponibles: ${disponibles.join(", ")}.`);
  }
  const spec = esAgente ? AGENT_COMMANDS[sub] : API_SUBCOMMANDS[sub];
  // `--yes` solo se acepta donde puede hacer algo: en los comandos del carril
  // que escriben o cuestan. Aceptarlo en `api verify` sin usarlo sería la misma
  // opción-que-no-se-usa que el CLI rechaza en todas partes.
  const opts = esAgente && agentNecesitaConfirmacion(spec) ? [...spec.opts, "yes"] : spec.opts;
  // Antes del chequeo genérico: un flag que existe en OTRO comando del carril
  // merece decir por qué no vale acá. Después, `assertKnownFlags` lo tomaría
  // como desconocido y el motivo real no se vería nunca.
  for (const [flag, motivo] of Object.entries(spec.rechaza ?? {})) {
    if (flags[flag] !== undefined) throw new UsageError(motivo);
  }
  assertKnownFlags(flags, opts, `api ${sub}`, API_FLAGS);
  const FORMAS = {
    run: `${cmd} api run '<nombre>' [--var clave=valor] [--strict]`,
    loop: `${cmd} api loop --kb <slug> '<pregunta>'`,
  };
  const forma = FORMAS[sub] ?? `${cmd} api ${sub}`;
  assertPositionals(positional, spec.posicionales ?? 2, `api ${sub}`, forma);
  // El rechazo de `loop` sin pregunta NO va acá, sino dentro de su handler:
  // acá arriba throwear se saltea la traza y deja stdout en cero bytes bajo
  // `--json`. Además partía en dos el mismo error — `""` moría acá y `"   "`
  // adentro, con documentos distintos para dos formas de lo mismo.
  if (sub === "run" && !positional[2]) {
    throw new UsageError(`Falta el nombre de la petición.\n  Forma esperada: ${forma}\n  Vela con:  ${cmd} api list`);
  }

  const onDebug = flags.verbose ? (msg) => console.error(`[sq-test] ${msg}`) : null;

  if (sub === "health") {
    // Sin token a propósito: es lo que hace que un fallo acá señale la URL.
    const { apiUrl } = resolveApiConfig(flags, { requireToken: false });
    if (onDebug) onDebug(`celda ${apiUrl}`);
    const client = new SequentiaApiClient({ baseUrl: apiUrl, onDebug });

    const t0 = performance.now();
    const { status, data } = await client.health();
    const ms = performance.now() - t0;

    if (flags.json) {
      // La invariante vale igual acá: bajo --json, stdout lleva JSON válido y
      // nada más. El tiempo es narración y va por stderr.
      console.log(JSON.stringify(data, null, 2));
      console.error(`${status} · ${formatMs(ms)}`);
    } else {
      printPretty(data);
      console.log(`\n${status} · ${formatMs(ms)} · ${apiUrl}`);
    }
    return EXIT_OK;
  }

  if (esAgente) {
    // La guarda va primero y antes de cualquier config: `api gap-report` sin
    // --yes tiene que decir eso, no "falta la URL de la celda".
    if (agentNecesitaConfirmacion(spec) && !flags.yes) {
      const { que, detalle } = fraseDeEfecto(spec);
      throw new UsageError(
        `"api ${sub}" ${que}.` +
          (detalle ? `\n  Qué deja: ${detalle}` : "") +
          `\n  Volvé a correrlo con --yes si querés hacerlo de verdad.`,
      );
    }

    const { apiUrl, token } = resolveApiConfig(flags);
    // El cuerpo se arma DESPUÉS de conocer la celda porque `feedback` valida
    // contra ella el retrievalId recordado: un id de otra celda no identifica
    // nada acá. Y se arma DOS veces: primero con lo tipeado, para que un tope
    // fuera de rango o un rating inválido fallen antes de salir a la red a
    // resolver el slug; después con la KB ya resuelta, que es lo que se manda.
    spec.build(flags, { celda: apiUrl });
    const client = new SequentiaApiClient({ baseUrl: apiUrl, token, onDebug });
    const resueltos = await resolverKbsDeFlags(flags, (raw) => resolveKbIdApi(client, raw));
    const body = spec.build(resueltos, { celda: apiUrl });
    const ruta = typeof spec.ruta === "function" ? spec.ruta(resueltos) : spec.ruta;

    const cabeceras = {};
    if (spec.idempotencia && body !== undefined) {
      // Derivada del cuerpo entero: reintentar lo mismo deduplica, y mandar
      // algo distinto es otra observación. Una clave más estrecha daría 409
      // durante 24 h ante un cambio legítimo; una más ancha suprimiría
      // observaciones que el contador del servidor cuenta.
      cabeceras["x-idempotency-key"] = claveIdempotencia(spec.idempotencia, body);
    }

    if (onDebug) onDebug(`celda ${apiUrl} · ${spec.metodo} ${ruta}`);

    const t0 = performance.now();
    const { status, data } = await client.request(spec.metodo, ruta, { body, headers: cabeceras });
    const ms = performance.now() - t0;

    // Llegar acá ya implica 2xx: `request` lanza ante cualquier otra cosa. Es
    // lo que hace que nunca se recuerde un id venido de un 402, 500 o 502.
    if (spec.captura === "retrievalId" && data?.retrievalId) {
      recordarRetrieval({ id: data.retrievalId, kb: String(flags.kb), kbId: resueltos.kb, celda: apiUrl });
    }

    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      console.error(`${status} · ${formatMs(ms)}`);
    } else {
      printPretty(data);
      console.log(`\n${status} · ${formatMs(ms)} · ${spec.metodo} ${ruta}`);
      if (spec.captura === "retrievalId" && data?.retrievalId) {
        // El comando se arma con el mismo constructor que el resto: la KB entra
        // citada, así que un slug con espacios o comillas sigue siendo pegable.
        const califica = buildCommandLine("api feedback", { kb: flags.kb, rating: "helpful" }, { needsYes: true });
        console.log(`retrievalId recordado por ${RETRIEVAL_TTL_MS / 60000} min. Para calificar:\n  ${califica}`);
      }
    }
    return EXIT_OK;
  }

  if (sub === "doctor") {
    const { apiUrl, token } = resolveApiConfig(flags);
    const client = new SequentiaApiClient({ baseUrl: apiUrl, token, onDebug });

    // Se dice ANTES de sondear, no en el informe: quien lo corre tiene que
    // saber qué va a tocar mientras lo toca, no después. Un diagnóstico que
    // factura no es un diagnóstico.
    console.error("Sondeo solo las peticiones que la colección declara sin escrituras y sin créditos.");
    console.error("No se toca ninguna que cobre o escriba, así que hay scopes que quedan sin sondear.");

    // La narración va a stderr SIEMPRE, no solo bajo --json: es progreso, y
    // mezclarla con el informe haría que `api doctor > informe.txt` guardara
    // los pasos en vez del resultado.
    const t0 = performance.now();
    const informe = await diagnosticar(client, {
      onPaso: (fase, que) => console.error(fase === "celda" ? `· ${que}` : `· sondeando ${que}`),
    });
    const ms = performance.now() - t0;

    if (flags.json) {
      console.log(JSON.stringify(informe, null, 2));
    } else {
      console.log(formatearInforme(informe).join("\n"));
      console.log(`${informe.sondeos.length} sondeos · ${formatMs(ms)}`);
    }
    // Una celda que no responde es un fallo de transporte y sale con 3: el
    // diagnóstico no pudo hacerse. Todo lo demás salió con 0 porque el informe
    // ES el resultado — una key sin un scope no es un fallo del comando.
    return informe.celda.alcanzable ? EXIT_OK : EXIT_TRANSPORT;
  }

  if (sub === "collection") {
    if (!flags.check && !flags.refresh) {
      throw new UsageError(
        `"api collection" necesita --check o --refresh.\n` +
          `  --check    contrasta la colección empaquetada con la publicada\n` +
          `  --refresh  además guarda lo traído en ${CACHE_FILE}`,
      );
    }
    const url = resolveCollectionUrl();

    if (onDebug) onDebug(`trayendo ${url.replace(/access_key=[^&]*/, "access_key=…")}`);
    const publicada = await traerPublicada(url);
    // El catálogo se arma ANTES de guardar: armarlo es lo que valida, y una
    // colección remota rota no tiene que quedar en la caché con el comando
    // fallando. `--check` es de solo lectura y no toca el disco.
    const remoto = catalogoDe(publicada);
    const local = cargarCatalogo();
    const derivas = comparar(local, remoto);
    const destino = flags.refresh ? guardarCache(publicada) : null;

    if (flags.json) {
      console.log(JSON.stringify({ derivas, cache: flags.refresh ? destino : null }, null, 2));
    } else {
      console.log(formatearDerivas(derivas).join("\n"));
      if (flags.refresh) console.log(`\nCaché en ${destino}`);
    }
    // Una deriva no es un fallo del comando: es su hallazgo. Pero tiene que
    // poder romper un CI, así que sale con 1 — el mismo código que usa el CLI
    // para "la operación se hizo y el resultado es negativo".
    return derivas.length ? EXIT_TOOL_ERROR : EXIT_OK;
  }

  if (sub === "loop") {
    // La traza se crea ANTES de validar los flags y de resolver la config, no
    // junto a la primera llamada. Los rechazos tempranos —falta la pregunta,
    // falta --kb, falta SQ_TEST_LLM_URL— salían por el manejador de arriba sin
    // pasar por acá, y dejaban stdout en CERO BYTES bajo `--json`: exactamente
    // el caso que la invariante promete que no existe. Quien parsea la salida
    // no debería tener que distinguir "murió antes de anotar un paso" de "se
    // murió el proceso", y el exit code ya dice cuál de los dos fue.
    const traza = [];
    const emitirJson = () => {
      if (flags.json) console.log(JSON.stringify(traza, null, 2));
    };

    try {
      const pregunta = positional[2];
      if (pregunta === undefined) {
        throw new UsageError(`Falta la pregunta.\n  Forma esperada: ${forma}`);
      }
      if (!String(pregunta).trim()) {
        // Un `"$q"` vacío en un script llega acá, no al caso de arriba, y es el
        // más frecuente de los dos: la variable existe y salió en blanco.
        throw new UsageError("La pregunta no puede estar en blanco: no hay nada que recuperar.");
      }
      const kb = required(flags, "kb", "la knowledge base");

      // El umbral es la ÚNICA cifra de política del bucle. Todo lo demás sale de
      // lo que contesta el servidor.
      let umbral = MAX_SEND_RISK;
      if (flags["max-send-risk"] !== undefined) {
        const n = Number(flags["max-send-risk"]);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
          throw new UsageError(`--max-send-risk es un riesgo, así que va entre 0 y 1 (recibí "${flags["max-send-risk"]}")`);
        }
        umbral = n;
      }

      // Los dos carriles tienen topes distintos: /retrieve topa en 50 y /query en
      // 20. Con --managed se corren los dos con el MISMO número, así que un valor
      // que uno acepta y el otro no se RECHAZA en vez de recortarse — recortar en
      // silencio compararía dos cosas distintas y llamaría a eso un contraste.
      let maxResults;
      if (flags["max-results"] !== undefined) {
        const tope = flags.managed ? MANAGED_MAX_RESULTS : RETRIEVE_MAX_RESULTS;
        if (flags.managed && Number(flags["max-results"]) > MANAGED_MAX_RESULTS) {
          // Antes del chequeo genérico, para que se lea el POR QUÉ del tope y
          // no solo el rango: el genérico lo rechazaría igual, pero diciendo
          // "entre 1 y 20" sin nombrar al carril gestionado.
          throw new UsageError(`--managed contrasta contra /agent/query, que topa en ${MANAGED_MAX_RESULTS}.`);
        }
        maxResults = intInRange(flags, "max-results", 1, tope);
      }

      // `--no-generate` para tras recuperar, así que ni verifica ni contrasta:
      // aceptar opciones que gobiernan esos pasos y no usarlas es el fallo
      // silencioso que este CLI rechaza en todas partes (invariante 3).
      if (flags["no-generate"]) {
        for (const opt of ["show-evidence", "managed"]) {
          if (flags[opt]) {
            throw new UsageError(
              `--${opt} no hace nada con --no-generate: el bucle para tras recuperar,\n` +
                "  así que no hay verificación que mostrar ni carril gestionado que contrastar.",
            );
          }
        }
      }

      const { apiUrl, token } = resolveApiConfig(flags);
      // El modelo se resuelve ANTES de la primera llamada. `/agent/retrieve`
      // gasta créditos, y una corrida que no puede terminar por falta de config
      // no debería gastarlos primero para después decir que falta una variable.
      // Es lo que hace que el 2 signifique de verdad "rechazada antes de empezar".
      const llm = flags["no-generate"] ? null : resolveLlmConfig(flags);
      const client = new SequentiaApiClient({ baseUrl: apiUrl, token, onDebug });
      // El slug se resuelve acá, con TODO ya validado: es la primera llamada
      // a la red, y no gasta créditos.
      const kbId = await resolveKbIdApi(client, kb);

      // La narración va a stderr siempre: bajo --json el único valor de stdout es
      // la traza, y sin --json el informe se lee igual con el progreso al lado.
      const mostrarEvidencia = Boolean(flags["show-evidence"]);
      if (!mostrarEvidencia && !flags["no-generate"]) {
        // `/verify` recupera a visibilidad INTERNA sea cual sea el alcance de la
        // key, así que su evidencia se oculta salvo que la pidan. Solo se avisa
        // cuando de verdad va a haber una verificación.
        console.error("(la evidencia de verificación va oculta: /verify recupera a visibilidad interna — --show-evidence para verla)");
      }

      await correrBucle({
        client,
        traza,
        pregunta,
        kb: kbId,
        opciones: {
          umbral,
          maxResults,
          generarRespuesta: !flags["no-generate"],
          llm,
          gestionado: Boolean(flags.managed),
          onDebug,
        },
        // Los pasos son PROGRESO y van a stderr. La decisión no: es el
        // resultado, y con `api loop > decision.txt` tiene que ser lo que queda
        // en el archivo — narrarla por stderr dejaría el archivo vacío.
        onPaso: (paso) => {
          if (paso.paso !== "decidir") console.error(narrar(paso, { mostrarEvidencia, mostrarRespuesta: true }));
        },
      });

      // La traza es un ARRAY en todos los caminos —incluido el que muere temprano,
      // que emite `[]`—: quien la parsea no debería escribir dos formas según el
      // desenlace, y el tipo no puede cambiar con él.
      emitirJson();
      if (!flags.json) {
        const fin = traza.findLast((p) => p.paso === "decidir");
        if (fin) console.log(narrar(fin, { mostrarEvidencia }).trimStart());
        // El comando para calificar la corrida más tarde, si hay un id que lo
        // permita. Va después de la decisión porque es lo que se hace con ella.
        const rec = traza.find((p) => p.paso === "recuperar");
        if (rec?.retrievalId) console.log(comandoParaCalificar(rec.retrievalId, kb));
      }

      // 0 mandar · 1 escalar. Un `--no-generate` no decide nada, y sale 0 porque
      // hizo lo que se le pidió: el desenlace está en la traza, no en el código.
      return decisionDe(traza) === "escalar" ? EXIT_TOOL_ERROR : EXIT_OK;
    } catch (err) {
      // El documento sale IGUAL, y después se relanza: el error lo sigue
      // reportando el manejador de arriba, con su exit code. Cubre los dos
      // desenlaces con una sola salida: el que muere a mitad de camino emite lo
      // anotado hasta ahí, y el que se rechaza antes de empezar emite `[]`.
      emitirJson();
      throw err;
    }
  }

  if (sub === "list") {
    // No necesita credencial ni red: la colección viaja en el paquete. Es el
    // análogo REST de `tools`, salvo que `tools` pregunta al servidor y esto
    // lee lo que el cliente trae — la deriva entre ambos la caza S9.
    const { entradas } = cargarCatalogo();
    const filas = [...entradas.values()];

    if (flags.json) {
      console.log(JSON.stringify(filas.map((e) => ({ ...e, variables: [...e.variables] })), null, 2));
      return EXIT_OK;
    }

    printTable(filas, [
      { header: "PETICIÓN", get: (e) => e.nombre },
      { header: "MÉTODO", get: (e) => e.metodo },
      { header: "SCOPES", get: (e) => e.scopes.join(" | ") || "—" },
      { header: "EFECTOS", get: (e) => efectosDe(e) },
      // Las variables solo con --verbose: es lo que hay que pasar con --var, y
      // sin verlas no hay forma de saber que un `--var query=…` no se usaría.
      ...(flags.verbose ? [{ header: "VARIABLES", get: (e) => [...e.variables].join(", ") || "—" }] : []),
    ]);
    const escriben = filas.filter((e) => e.persists).length;
    const gastan = filas.filter((e) => e.spendsCredits).length;
    console.log(`\n${filas.length} peticiones · ${escriben} escriben · ${gastan} gastan créditos.`);
    console.log(`Para correr una:  ${cmd} api run '<nombre>'`);
    if (!flags.verbose) console.log(`Para ver qué variables usa cada una:  ${cmd} api list --verbose`);
    return EXIT_OK;
  }

  if (sub === "run") {
    const { entradas, coleccion } = cargarCatalogo();
    const entrada = buscarPeticion(entradas, positional[2]);
    const vars = parseVars(flags.var);

    // Un `--var` que ninguna `{{clave}}` de la petición nombra no llega al
    // servidor. Se avisa antes de la red y de la guarda: quien escribió
    // `--var query=…` cree estar mandando su pregunta, y la respuesta —éxito,
    // con la pregunta literal de la colección— no deja verlo (#71).
    const sobrantes = variablesNoUsadas(entrada, vars);
    if (sobrantes.length) {
      const usa = entrada.variables.size ? `variables que sí usa: ${[...entrada.variables].join(", ")}` : "no usa ninguna variable";
      const aviso = `${sobrantes.map((v) => `--var ${v}`).join(", ")} no lo usa esta petición; ${usa}`;
      if (flags.strict) throw new UsageError(`${aviso}.\n  Sin --strict es solo un aviso; la lista completa:  ${cmd} api list --verbose`);
      console.error(`aviso: ${aviso}. (Con --strict, es un error.)`);
    }

    // La guarda va ANTES de resolver variables y antes de cualquier red, y sale
    // de la metadata de la propia petición: una petición nueva que escribe o
    // cuesta nace protegida, sin que nadie tenga que acordarse de agregarla a
    // una lista. Es la misma promesa que SIDE_EFFECT_TOOLS da en el carril MCP.
    if (necesitaConfirmacion(entrada) && !flags.yes) {
      const { que, detalle } = fraseDeEfecto(entrada);
      throw new UsageError(
        `"${entrada.nombre}" ${que}.` +
          (detalle ? `\n  Qué deja: ${detalle}` : "") +
          `\n  Volvé a correrlo con --yes si querés hacerlo de verdad.`,
      );
    }

    // Resolver antes de pedir la config: una variable faltante es un error de
    // uso, y tiene que verse aunque todavía no haya celda configurada.
    let peticion = resolverPeticion(entrada, vars, coleccion);

    const { apiUrl, token } = resolveApiConfig(flags, { requireToken: entrada.auth });
    const client = new SequentiaApiClient({ baseUrl: apiUrl, token, onDebug });
    // `{{kbId}}` es la variable que la colección usa para la KB, y acepta el
    // slug igual que `--kb`: se resuelve con una petición que no gasta nada.
    // Solo si la petición la usa: un `kbId` sobrante ya se avisó arriba, y
    // resolverlo sería salir a la red por una variable que no se manda.
    if (vars.kbId !== undefined && entrada.variables.has("kbId") && !esUuid(vars.kbId)) {
      peticion = resolverPeticion(entrada, { ...vars, kbId: await resolveKbIdApi(client, vars.kbId) }, coleccion);
    }
    if (onDebug) onDebug(`celda ${apiUrl} · ${peticion.metodo} ${peticion.ruta}`);

    const t0 = performance.now();
    const { status, data } = await client.request(peticion.metodo, peticion.ruta, {
      body: peticion.body,
      auth: peticion.auth,
      headers: peticion.cabeceras,
    });
    const ms = performance.now() - t0;

    if (flags.json) {
      console.log(JSON.stringify(data, null, 2));
      console.error(`${status} · ${formatMs(ms)}`);
    } else {
      printPretty(data);
      console.log(`\n${status} · ${formatMs(ms)} · ${peticion.metodo} ${peticion.ruta}`);
    }
    return EXIT_OK;
  }

  // Inalcanzable mientras el catálogo y este switch estén sincronizados; si
  // alguien agrega una entrada y olvida el caso, que se note acá y no con un
  // `undefined` más adelante.
  throw new UsageError(`El subcomando "${sub}" está declarado pero no implementado.`);
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------
async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  parsedFlags = flags;

  if (flags.help) {
    console.log(usage());
    return EXIT_OK;
  }

  if (positional.length === 0) {
    // Sin argumentos y con terminal: el menú. Por pipe o redirección se
    // mantiene ayuda + exit 2, para no colgar un script esperando input que
    // nunca llega.
    if (stdin.isTTY && stdout.isTTY) {
      // Los flags de configuración se le pasan al menú. Descartarlos hacía que
      // `sq-test --url <otro>` abriera un menú apuntando al endpoint default:
      // una opción ignorada en silencio, con acciones que cobran crédito.
      assertKnownFlags(flags, [], "el menú", MENU_FLAGS);
      const { correrMenu } = await import("./menu.mjs");
      return correrMenu({ flags });
    }
    console.log(usage());
    return EXIT_USAGE;
  }

  const commandName = positional[0];

  // `init` va antes de resolveConfig: existe justamente para cuando todavía no
  // hay config, así que no puede exigirla.
  if (commandName === "init") {
    assertKnownFlags(flags, [], "init", new Set());
    assertPositionals(positional, 1, "init", "sq-test init");
    return comandoInit();
  }

  // El carril API va antes de resolver la config MCP: usa otro endpoint, otra
  // resolución, y `api health` no necesita credencial.
  if (commandName === "api") {
    return await comandoApi(flags, positional);
  }

  const isCall = commandName === "call";
  const isTools = commandName === "tools";
  // Object.hasOwn y no un acceso directo: COMMANDS["hasOwnProperty"] devuelve
  // la función heredada del prototipo, que pasa el chequeo de abajo y revienta
  // después con un TypeError crudo en vez de "comando desconocido".
  const command = Object.hasOwn(COMMANDS, commandName) ? COMMANDS[commandName] : undefined;

  if (!command && !isCall && !isTools) {
    throw new UsageError(`Comando desconocido "${commandName}". Corré --help para ver la lista.`);
  }

  const { url, token } = resolveConfig(flags);
  const onDebug = flags.verbose ? (msg) => console.error(`[sq-test] ${msg}`) : null;
  if (onDebug) onDebug(`endpoint ${url}`);

  const client = new SequentiaMcpClient({ url, token, onDebug });

  try {
    // --- tools: lo que el servidor declara realmente ---
    if (isTools) {
      assertKnownFlags(flags, [], "tools");
      assertPositionals(positional, 1, "tools", "node sq-test.mjs tools");
      const { tools, envelope } = await client.listTools();
      if (flags.raw) {
        // --raw es el sobre JSON-RPC; --json, el payload des-anidado. Antes los
        // dos imprimían lo mismo acá y --raw no servía para depurar tools/list.
        console.log(JSON.stringify(envelope, null, 2));
      } else if (flags.json) {
        console.log(JSON.stringify(tools, null, 2));
      } else {
        printTable(tools, [
          { header: "HERRAMIENTA", get: (t) => t.name },
          { header: "REQUERIDOS", get: (t) => (t.inputSchema?.required ?? []).join(", ") || "—" },
          { header: "OPCIONALES", get: (t) => Object.keys(t.inputSchema?.properties ?? {}).filter((p) => !(t.inputSchema?.required ?? []).includes(p)).join(", ") || "—" },
        ]);
        console.log(`\n${tools.length} herramienta(s).`);
      }
      return EXIT_OK;
    }

    // --- call: escotilla genérica ---
    let toolName;
    let args;
    let printer = printPretty;

    if (isCall) {
      // `call` no toma opciones propias: los argumentos van en el JSON posicional.
      assertKnownFlags(flags, [], "call");
      assertPositionals(positional, 3, "call", "node sq-test.mjs call <tool> '<json-args>'");
      toolName = positional[1];
      if (!toolName) throw new UsageError("Uso: node sq-test.mjs call <tool> '<json-args>'");
      const rawArgs = positional[2] ?? "{}";
      try {
        args = JSON.parse(rawArgs);
      } catch (err) {
        throw new UsageError(`Los argumentos deben ser JSON válido: ${err.message}`);
      }
      if (args === null || typeof args !== "object" || Array.isArray(args)) {
        throw new UsageError("Los argumentos deben ser un objeto JSON");
      }
    } else {
      toolName = command.tool;
      printer = command.print;
      assertKnownFlags(flags, command.opts ?? [], commandName);
      assertPositionals(positional, 1, commandName, `node sq-test.mjs ${commandName} [opciones]`);
    }

    // La guarda va acá, por NOMBRE DE HERRAMIENTA, para que `call verify_claim`
    // no sea un bypass de la confirmación que exige el subcomando `verify-claim`.
    // Antes de cualquier red: el efecto no debe poder dispararse por accidente.
    // Mismo cuidado con el prototipo: `call toString` no debe parecer una
    // herramienta con efectos secundarios.
    if (Object.hasOwn(SIDE_EFFECT_TOOLS, toolName) && !flags.yes) {
      throw new UsageError(
        `"${toolName}" ${SIDE_EFFECT_TOOLS[toolName]}.\n` +
          `  Volvé a correrlo con --yes si querés hacerlo de verdad.`,
      );
    }

    if (!isCall) {
      if (!flags.kb && command.needsKb) {
        throw new UsageError(`Falta --kb (UUID o slug de la knowledge base)`);
      }

      // `build` es puro, así que lo corremos primero con un KB de mentira solo
      // para validar el resto de los flags. Así un --limit fuera de rango falla
      // sin gastar el round-trip que cuesta resolver el slug de la KB.
      command.build(flags, PLACEHOLDER_KB_ID);

      // Recién ahora resolvemos slug -> UUID (una llamada a list_knowledge_bases).
      const kbId = flags.kb ? await resolveKbId(client, String(flags.kb)) : undefined;
      args = command.build(flags, kbId);
    }

    if (onDebug) onDebug(`${toolName} ${JSON.stringify(args)}`);
    const { data, envelope } = await client.call(toolName, args);

    if (flags.raw) {
      console.log(JSON.stringify(envelope, null, 2));
    } else if (flags.json) {
      // Siempre serializado, también cuando el payload es texto plano: un
      // string crudo no es JSON válido y rompía el `| jq` que --json promete.
      console.log(JSON.stringify(data, null, 2));
    } else {
      printer(data);
    }
    return EXIT_OK;
  } finally {
    await client.close();
  }
}

// El catch vive fuera de main() y necesita saber si se pidió --raw. Lo publica
// main() apenas parsea: un segundo escaneo de process.argv sería otra fuente de
// verdad y ya divergía (no reconocía la forma `--raw=true`).
let parsedFlags = {};

try {
  process.exitCode = await main();
} catch (err) {
  // Con --raw el sobre JSON-RPC va a stdout igual que en el camino feliz:
  // depurar el transporte hace falta sobre todo cuando algo falla.
  if (err instanceof McpToolError && parsedFlags.raw && err.envelope) console.log(JSON.stringify(err.envelope, null, 2));
  // Qué es y qué se muestra lo decide `describirError`, compartido con el menú;
  // acá solo se pone el prefijo del CLI y el exit code.
  const { clase, codigo, lineas } = describirError(err);
  const [primera, ...resto] = lineas;
  const prefijo = clase === "uso" || clase === "contrato" ? "Error: " : clase === "transporte" ? "Error de " : "";
  console.error(`${prefijo}${primera}`);
  for (const linea of resto) console.error(linea);
  process.exitCode = codigo;
}
