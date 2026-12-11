// Lo que va de la persona a Claude: capturas pegadas o arrastradas al panel, imágenes anotadas
// e imágenes pegadas en el chat que se guardan como archivo. Independiente de VS Code para testearlo solo.
import * as fs from "fs";
import * as path from "path";

/** Tope de una imagen que llega del panel (una captura 4K en PNG ronda los 10-20 MB). */
export const MAX_UPLOAD_BYTES = 40 * 1024 * 1024;

/** Formatos de imagen que se aceptan, reconocidos por sus primeros bytes, no por lo que diga el nombre. */
export function sniffImage(b: Buffer): "png" | "jpg" | "gif" | "webp" | "bmp" | undefined {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1"))) return "gif";
  if (b.length >= 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP") return "webp";
  if (b.length >= 2 && b[0] === 0x42 && b[1] === 0x4d) return "bmp";
  return undefined;
}

/** «data:image/png;base64,…» → bytes. Cualquier otra cosa → undefined. */
export function decodeDataUrl(s: unknown): Buffer | undefined {
  if (typeof s !== "string") return undefined;
  const m = /^data:image\/[a-z0-9.+-]+;base64,([A-Za-z0-9+/=\s]+)$/i.exec(s);
  if (!m) return undefined;
  const b = Buffer.from(m[1], "base64");
  return b.length ? b : undefined;
}

/** Trozo de nombre de archivo sin sorpresas: ni rutas, ni comillas, ni espacios, ni caracteres de control. */
export function safeStem(name: string, fallback = "image"): string {
  const base = path.basename(String(name || "")).replace(/\.[a-z0-9]{1,5}$/i, "");
  const clean = base.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^\w.-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "").replace(/-{2,}/g, "-").slice(0, 60);
  return clean || fallback;
}

/** 2026-12-11 15:30:12 → «20261211-153012», para que los nombres se ordenen por fecha. */
export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * Carpeta donde se guarda lo que se le manda a Claude. Dentro del proyecto, porque Claude lee sin pedir permiso
 * lo que está en su carpeta de trabajo; con un .gitignore propio para no ensuciar el repositorio.
 * `root`: si se da, la carpeta tiene que quedar dentro (un repositorio preparado podría traer «.visor» como enlace
 * a otro sitio, p. ej. ~/.ssh). Nunca se sigue un enlace simbólico, ni en la carpeta ni en su .gitignore.
 */
export function ensureOutbox(dir: string, root?: string, privateDir = false): string {
  // Carpeta temporal compartida (sin proyecto abierto): solo legible por este usuario.
  fs.mkdirSync(dir, { recursive: true, mode: privateDir ? 0o700 : undefined });
  const st = fs.lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is a link or not a folder`);
  if (root) {
    const real = fs.realpathSync(dir);
    const realRoot = fs.realpathSync(root);
    if (real !== realRoot && !real.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep)) {
      throw new Error(`${dir} is outside ${root}`);
    }
  }
  // Carpeta compartida (la temporal, sin proyecto abierto): tiene que ser nuestra.
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if (privateDir && process.platform !== "win32" && (st.mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  try {
    // «wx» no sigue enlaces: un .gitignore que sea un enlace (aunque apunte a la nada) da EEXIST y no se toca.
    fs.writeFileSync(path.join(dir, ".gitignore"), "# Visor: images you sent to Claude. Not part of the project.\n*\n", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
  }
  return dir;
}

/** ¿El .gitignore de la carpeta ignora todo (una línea «*»)? Un repositorio podría traer uno que no. */
export function ignoresAll(dir: string): boolean {
  try {
    return fs.readFileSync(path.join(dir, ".gitignore"), "utf8").split(/\r?\n/).some((l) => l.trim() === "*" || l.trim() === "/*");
  } catch {
    return false;
  }
}

/** Escribe sin pisar nada: si el nombre ya existe, añade -2, -3… */
export function writeUnique(dir: string, stem: string, ext: string, bytes: Buffer, mode?: number): string {
  for (let i = 1; i < 1000; i++) {
    const file = path.join(dir, `${stem}${i === 1 ? "" : "-" + i}.${ext}`);
    try {
      fs.writeFileSync(file, bytes, { flag: "wx", mode });
      return file;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
  }
  throw new Error("too many files with the same name");
}

export interface Mark {
  n: number;
  kind: "box" | "arrow" | "pin";
  /** En píxeles de la imagen original: caja [x1, y1, x2, y2], flecha [desde x, y, hasta x, y], chincheta [x, y]. */
  at: number[];
  note?: string;
}

/** Una línea, sin caracteres de control (un salto de línea en la terminal equivaldría a pulsar Enter). */
export function oneLine(s: unknown, max = 500): string {
  return String(s ?? "").replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max);
}

/** Valida lo que manda el visor: números finitos, redondeados y dentro de la imagen. */
export function cleanMarks(raw: unknown, w: number, h: number): Mark[] {
  if (!Array.isArray(raw)) return [];
  const out: Mark[] = [];
  for (const m of raw.slice(0, 99)) {
    if (!m || typeof m !== "object") continue;
    const kind = (m as any).kind;
    if (kind !== "box" && kind !== "arrow" && kind !== "pin") continue;
    const at = (m as any).at;
    const need = kind === "pin" ? 2 : 4;
    if (!Array.isArray(at) || at.length !== need || !at.every((v: unknown) => typeof v === "number" && isFinite(v))) continue;
    const c = at.map((v: number, i: number) => Math.round(Math.max(0, Math.min(i % 2 ? h : w, v))));
    out.push({ n: out.length + 1, kind, at: c, note: oneLine((m as any).note) || undefined });
  }
  return out;
}

/** Dónde está cada marca, con palabras que Claude entiende sin ver la imagen. */
export function describeMark(m: Mark, words: { box: string; arrow: string; pin: string }): string {
  const [a, b, c, d] = m.at;
  const where =
    m.kind === "box" ? `${words.box} ${Math.min(a, c)},${Math.min(b, d)}–${Math.max(a, c)},${Math.max(b, d)}` :
    m.kind === "arrow" ? `${words.arrow} ${a},${b} → ${c},${d}` :
    `${words.pin} ${a},${b}`;
  return `${m.n} (${where})${m.note ? ": " + m.note : ""}`;
}

/** Nombre para enseñar en un aviso de VS Code: sin corchetes ni paréntesis, que ahí forman enlaces (también a comandos). */
export function plainName(s: unknown, max = 120): string {
  return oneLine(s, max).replace(/[[\]()<>`]/g, "");
}

/**
 * ¿Se puede escribir este texto en una terminal sin saber si dentro hay un shell (bash, zsh, fish, PowerShell, cmd)?
 * Nada que un shell interprete: ni $, `, \\, ;, &, |, <, >, (, ), !, %, *, ?, {, }, [, ], #, comillas dobles; comillas simples
 * solo las dos que envuelven una ruta; y nada de «VAR=…» al principio (asignaría una variable a lo que escriba el usuario).
 */
export function shellSafe(text: string): boolean {
  if (/[\\$`;&|<>()!%*?{}[\]#"]/.test(text)) return false;
  if ((text.match(/'/g) ?? []).length > 2) return false;
  return !/^[^\s/'"]*=/.test(text.trimStart());
}
