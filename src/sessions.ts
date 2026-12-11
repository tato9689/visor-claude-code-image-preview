// Encuentra la sesión de Claude Code que corresponde al workspace abierto.
import * as fs from "fs";
import * as os from "os";
import * as path from "path";

export function projectsRoot(): string {
  const base = process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
}

/** Claude Code guarda cada proyecto en una carpeta con la ruta codificada: /root/mi_web → -root-mi-web */
export function encodeProjectDir(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Lo que el panel sigue: una o varias sesiones de la misma carpeta de proyecto. */
export interface Sessions {
  dir: string;        // carpeta de ~/.claude/projects
  main: string;       // la sesión más reciente
  files: string[];    // main y las demás sesiones de esa carpeta con actividad reciente (dos Claude a la vez)
  own: boolean;       // false: no hay sesión de este workspace y se enseña la última de otro proyecto
  project?: string;   // carpeta de trabajo de esa sesión (para decir de qué proyecto es)
}

/** Una sesión que no se ha tocado en este tiempo ya no se sigue en paralelo. */
export const ACTIVE_MS = 30 * 60 * 1000;

/**
 * Las sesiones de la carpeta del workspace (si hay varias carpetas, la que tenga actividad más reciente);
 * si ninguna tiene, la última sesión de cualquier proyecto, marcada como ajena.
 * Lanza un error si ~/.claude/projects existe pero no se puede leer (permisos), para poder decirlo.
 */
export function findSessions(workspacePaths: string[], now = Date.now(), info?: { skipped: number }): Sessions | undefined {
  const root = projectsRoot();
  let best: { dir: string; list: Jsonl[] } | undefined;
  for (const ws of workspacePaths) {
    const dir = path.join(root, encodeProjectDir(ws));
    const list = jsonls(dir);
    if (list.length && (!best || list[0].mtime > best.list[0].mtime)) best = { dir, list };
  }
  let own = true;
  if (!best) {
    // Sin sesión propia se enseña la última de otro proyecto, pero no la de un programa que usa Claude por debajo
    // (`claude -p` en una tarea programada, casi siempre en una carpeta temporal): saltaría cada pocos minutos
    // a una sesión sin nada que ver y vaciaría el panel.
    own = false;
    let skipped = 0;
    for (const name of readdirOrThrow(root)) {
      const dir = path.join(root, name);
      if (isTempProject(name)) {
        skipped += jsonls(dir).length ? 1 : 0;
        continue;
      }
      // Solo se mira (y se lee) lo justo: de lo más nuevo a lo más viejo, hasta la primera sesión de una persona.
      const all = jsonls(dir);
      const i = all.findIndex((j) => !isAutomated(j.file, now));
      if (i > 0 || (i < 0 && all.length)) skipped++;
      if (i >= 0 && (!best || all[i].mtime > best.list[0].mtime)) best = { dir, list: all.slice(i) };
    }
    if (info) info.skipped = skipped;
  }
  if (!best) return undefined;
  const [first, ...rest] = best.list;
  const keep = (j: Jsonl) => now - j.mtime < ACTIVE_MS && (own || !isAutomated(j.file, now));
  const files = [first.file, ...rest.filter(keep).map((j) => j.file)];
  return { dir: best.dir, main: first.file, files, own, project: own ? undefined : sessionCwd(first.file) };
}

/** Carpeta de proyecto que corresponde a una carpeta temporal (/tmp/…, /var/tmp/…, la del sistema; en macOS, /private/…). */
export function isTempProject(name: string): boolean {
  return TEMP_PREFIXES.some((enc) => name === enc || name.startsWith(enc + "-"));
}

const TEMP_PREFIXES = (() => {
  const dirs = new Set([os.tmpdir(), "/tmp", "/var/tmp", "/private/tmp", "/private/var/tmp", "/private/var/folders"]);
  try {
    dirs.add(fs.realpathSync(os.tmpdir()));
  } catch { /* sin carpeta temporal: da igual */ }
  return [...dirs].map(encodeProjectDir);
})();

const automatedCache = new Map<string, boolean>();
const HEAD_BYTES = 64 * 1024;
const MAX_HEAD_BYTES = 1024 * 1024; // un primer mensaje muy largo (un artículo entero en `claude -p`) empuja la marca más abajo

/**
 * Sesión lanzada por un programa y no por una persona: Claude Code apunta «"entrypoint":"sdk-cli"» (o «sdk-…»)
 * en las líneas de `claude -p` y del Agent SDK, y «cli» en las de la terminal. Se mira el principio y se recuerda.
 * Una sesión de pocos segundos que aún no lo dice cuenta como automática por ahora (las de `claude -p` empiezan
 * con líneas sin la marca): así el panel no salta a ella y vuelve 4 s después.
 */
export function isAutomated(file: string, now = Date.now()): boolean {
  const hit = automatedCache.get(file);
  if (hit !== undefined) return hit;
  let head = "";
  let size = 0;
  let mtime = 0;
  try {
    const st = fs.statSync(file);
    size = st.size;
    mtime = st.mtimeMs;
    head = readHead(file, HEAD_BYTES);
    if (!ENTRY.test(head) && size > HEAD_BYTES) head = readHead(file, MAX_HEAD_BYTES);
  } catch {
    return false;
  }
  const m = ENTRY.exec(head);
  if (m) {
    const automated = m[1].startsWith("sdk");
    automatedCache.set(file, automated);
    return automated;
  }
  // Sin la marca: recién nacida (se vuelve a mirar), o de una versión de Claude Code que no la escribía.
  const young = now - mtime < 15_000 && size < MAX_HEAD_BYTES;
  if (!young) automatedCache.set(file, false);
  return young;
}

const ENTRY = /"entrypoint"\s*:\s*"([^"]*)"/;

function readHead(file: string, bytes: number): string {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    return buf.subarray(0, fs.readSync(fd, buf, 0, bytes, 0)).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** La carpeta de trabajo que Claude apunta en cada línea del historial («cwd»), mirando solo el principio. */
export function sessionCwd(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buf = Buffer.alloc(64 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      const m = /"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(buf.subarray(0, n).toString("utf8"));
      return m ? JSON.parse(`"${m[1]}"`) : undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

interface Jsonl { file: string; mtime: number }

/** Los .jsonl de una carpeta, del más reciente al más viejo. */
function jsonls(dir: string): Jsonl[] {
  const out: Jsonl[] = [];
  for (const name of safeReaddir(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const file = path.join(dir, name);
    try {
      out.push({ file, mtime: fs.statSync(file).mtimeMs });
    } catch {
      /* borrado entre readdir y stat */
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime);
}

function readdirOrThrow(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return []; // aún no se ha usado Claude Code
    throw err;
  }
}

/** Historiales de los subagentes de una sesión: <sesión>/subagents/*.jsonl */
export function subagentFiles(sessionFile: string): string[] {
  const dir = path.join(sessionFile.replace(/\.jsonl$/, ""), "subagents");
  return safeReaddir(dir)
    .filter((n) => n.endsWith(".jsonl"))
    .map((n) => path.join(dir, n));
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
