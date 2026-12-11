// Lector del historial de Claude Code (~/.claude/projects/<carpeta>/<sesión>.jsonl).
// Independiente de VS Code para poder testearlo solo. El formato no está documentado:
// todo lo que no se reconoce se ignora sin romper.

export type MediaKind = "image" | "svg" | "html" | "video" | "audio" | "pdf";

export interface MediaEvent {
  id: string;            // id del tool_use, estable para deduplicar
  kind: MediaKind;
  path?: string;         // ruta en disco, si la hay
  data?: string;         // base64, si el historial trae la imagen
  mediaType?: string;    // p. ej. image/png
  tool: string;          // Read, Write, Edit, mcp__…
  /** «sent»: Claude te lo ha mandado a propósito (SendUserFile). «pasted»: se lo has pegado tú (chat o panel). */
  action: "read" | "write" | "sent" | "pasted";
  /** Pie de foto que Claude puso al mandarlo. */
  caption?: string;
  timestamp?: string;
  /** Ruta sacada de un comando de terminal: hay que comprobar que el archivo existe y es reciente. */
  guess?: boolean;
  doneAt?: string;       // hora del resultado de la herramienta (cuándo acabó el comando)
  /** Viene del historial de un subagente, no de la sesión principal. */
  sub?: boolean;
}

const EXT: Record<string, MediaKind> = {
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", avif: "image", bmp: "image",
  svg: "svg",
  html: "html", htm: "html",
  mp4: "video", webm: "video", mov: "video",
  mp3: "audio", wav: "audio", ogg: "audio", oga: "audio", opus: "audio", m4a: "audio", aac: "audio", flac: "audio",
  pdf: "pdf",
};

// Todas las expresiones de abajo salen de esta lista: un formato nuevo solo se añade arriba.
// Las más largas primero («html» antes que «htm»), para que la alternativa no se quede corta.
const EXTS = Object.keys(EXT).sort((a, b) => b.length - a.length).join("|");

export function kindFromPath(p: string): MediaKind | undefined {
  const m = /\.([a-z0-9]+)$/i.exec(p);
  return m ? EXT[m[1].toLowerCase()] : undefined;
}

const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);

// Herramientas cuyo significado ya se conoce. Cualquier otra (las que vayan saliendo) pasa por la rama de respaldo.
const KNOWN_TOOLS = new Set([...WRITE_TOOLS, "Read", "Bash", "SendUserFile", "Glob", "Grep", "LS", "WebFetch", "WebSearch", "Task", "Agent", "TodoWrite"]);

// Rutas absolutas (o ~/) a archivos multimedia dentro de un comando de terminal.
// También rutas de Windows: C:\\carpeta\\foto.png o C:/carpeta/foto.png.
const PATH_IN_COMMAND = new RegExp(`(?:^|[\\s"'=(>])((?:~|\\/|[a-zA-Z]:[\\\\/])[^\\s"'<>|;&()]*\\.(?:${EXTS}))(?=$|[\\s"'<>|;&)])`, "gi");

// Lo mismo entre comillas, que es como van las rutas con espacios ("C:\\Mis juegos\\portada.png").
const QUOTED_PATH_IN_COMMAND = new RegExp(`(["'])((?:~|\\/|[a-zA-Z]:[\\\\/])[^"'\\n]*?\\.(?:${EXTS}))\\1`, "gi");

// Rutas relativas a la carpeta de trabajo («-o art/mayor.png», «./out.webp»), que es como las
// escribe Claude casi siempre. Sin «:» para no confundirlas con URLs ni con unidades de Windows.
const REL_PATH_IN_COMMAND = new RegExp(`(?:^|[\\s"'=(>])((?:\\.{1,2}/)?[\\w][^\\s"'<>|;&():]*\\.(?:${EXTS}))(?=$|[\\s"'<>|;&)])`, "gi");
const QUOTED_REL_PATH = new RegExp(`(["'])((?![~/]|[a-zA-Z]:)[^"'\\n:]*?\\.(?:${EXTS}))\\1`, "gi");

/** Rutas relativas a archivos multimedia en un comando; se resuelven contra el cwd del transcript. */
export function relativePathsInCommand(cmd: string): string[] {
  const found = new Set<string>();
  for (const m of cmd.matchAll(QUOTED_REL_PATH)) found.add(m[2]);
  for (const m of cmd.matchAll(REL_PATH_IN_COMMAND)) if (!found.has(m[1])) found.add(m[1]);
  return [...found];
}

/** La ruta tal cual si ya es absoluta (/…, ~/…, C:\\…) o no hay carpeta de trabajo; si no, resuelta contra ella. */
function absolute(p: string, cwd: string | undefined): string {
  return !cwd || /^(?:[\/~]|[a-zA-Z]:[\\/])/.test(p) ? p : resolveFrom(cwd, p);
}

/** Une una ruta relativa con la carpeta de trabajo, con el separador que use esa carpeta. */
export function resolveFrom(cwd: string, rel: string): string {
  const win = /^[a-zA-Z]:\\/.test(cwd);
  const sep = win ? "\\" : "/";
  const clean = rel.replace(/^\.\//, "");
  return cwd.replace(/[\\/]+$/, "") + sep + (win ? clean.replace(/\//g, "\\") : clean);
}

/** Rutas multimedia que aparecen en un comando de Bash (las imágenes de Gemini/fal se generan así). */
export function pathsInCommand(cmd: string): string[] {
  const found = new Set<string>();
  for (const m of cmd.matchAll(QUOTED_PATH_IN_COMMAND)) found.add(m[2]);
  for (const m of cmd.matchAll(PATH_IN_COMMAND)) found.add(m[1]);
  return [...found];
}

// Campos donde las herramientas MCP de imagen/vídeo (fal, Gemini, ComfyUI…) dicen dónde guardan el archivo.
const MCP_PATH_KEYS = ["output_path", "outputPath", "save_path", "savePath", "save_to", "saveTo", "output_file", "outputFile",
  "out", "output", "path", "file", "filename", "image_path", "imagePath", "video_path", "videoPath", "destination"];

/** Ruta multimedia en los argumentos de una herramienta MCP, si la hay. */
function mcpPath(input: any): string | undefined {
  if (!input || typeof input !== "object") return undefined;
  for (const k of MCP_PATH_KEYS) {
    const v = input[k];
    if (typeof v === "string" && kindFromPath(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) return v;
  }
  return undefined;
}

/** Rutas multimedia en los argumentos de una herramienta que Visor no conoce: campos de ruta y listas «files»/«paths». */
function inputPaths(input: any): string[] {
  if (!input || typeof input !== "object") return [];
  const out = new Set<string>();
  const take = (v: unknown) => {
    if (typeof v === "string" && kindFromPath(v) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) out.add(v);
  };
  for (const k of ["file_path", "filePath", ...MCP_PATH_KEYS]) take(input[k]);
  for (const k of ["files", "paths", "file_paths"]) if (Array.isArray(input[k])) input[k].forEach(take);
  return [...out];
}

/**
 * Archivos que SendUserFile no pudo entregar (demasiado grandes, por ejemplo). El fallo no viene como is_error:
 * el texto dice «N file(s) could NOT be delivered…» seguido de las rutas, y a veces toolUseResult.attachments lo detalla.
 */
function undeliveredPaths(text: string, toolUseResult: any): Set<string> {
  const out = new Set<string>();
  const i = text.search(/could NOT be delivered/i);
  if (i >= 0) {
    for (const line of text.slice(i).split("\n").slice(1)) {
      const m = /^\s+(.+?)(?:\s+\([^)]*\))?:\s/.exec(line);
      if (m) out.add(m[1]);
    }
  }
  const att = toolUseResult?.attachments;
  if (Array.isArray(att)) {
    for (const a of att) {
      const p = a?.path ?? a?.file ?? a?.filePath;
      if (a?.upload_error && typeof p === "string") out.add(p);
    }
  }
  return out;
}

/** El texto de un tool_result (cadena o lista de bloques de texto). */
function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((x: any) => (x?.type === "text" && typeof x.text === "string" ? x.text : "")).join("\n");
}

/** Cuántas cosas ha visto el lector: para explicar un panel vacío en vez de quedarse callado. */
export interface ParserStats { lines: number; badJson: number; toolResults: number; events: number }

/** Estado entre líneas: empareja cada tool_use con su tool_result. */
export class TranscriptParser {
  private pending = new Map<string, {
    tool: string; path?: string; command?: string; mcp?: string; cwd?: string; timestamp?: string;
    /** SendUserFile: lo que Claude te manda, con su pie de foto. */
    sent?: string[]; caption?: string;
    /** Herramienta desconocida: rutas candidatas, que solo cuentan si el archivo se acaba de tocar. */
    other?: string[];
  }>();
  readonly stats: ParserStats = { lines: 0, badJson: 0, toolResults: 0, events: 0 };

  /** Procesa una línea del .jsonl y devuelve los eventos multimedia que contiene. */
  parseLine(line: string): MediaEvent[] {
    const out = this.parse(line);
    this.stats.events += out.length;
    return out;
  }

  private parse(line: string): MediaEvent[] {
    this.stats.lines++;
    let d: any;
    try {
      d = JSON.parse(line);
    } catch {
      this.stats.badJson++;
      return [];
    }
    // Copias de la petición a la API: repiten los mismos tool_use/tool_result y los contarían dos veces.
    if (d?.type === "api-request-blob") return [];
    const content = d?.message?.content;
    if (!Array.isArray(content)) return [];
    const out: MediaEvent[] = [];
    const timestamp = typeof d.timestamp === "string" ? d.timestamp : undefined;

    // Imágenes que la persona ha pegado en el chat ([Image #N]): van sueltas en su mensaje, no en un tool_result.
    // Claude Code solo las guarda en una carpeta temporal; aquí se enseñan y se pueden guardar como archivo.
    if (d?.type === "user" && !d.isMeta) {
      const pasted = content.filter((b: any) => b?.type === "image" && b.source?.type === "base64" && typeof b.source.data === "string");
      const ids: unknown[] = Array.isArray(d.imagePasteIds) ? d.imagePasteIds : [];
      const key = typeof d.uuid === "string" ? d.uuid : `${timestamp ?? "?"}:${this.stats.lines}`;
      pasted.forEach((img: any, i: number) => {
        const n = typeof ids[i] === "number" ? (ids[i] as number) : undefined;
        out.push({ id: `paste:${key}#${i}`, kind: "image", data: img.source.data, mediaType: img.source.media_type, tool: "paste", action: "pasted", caption: n !== undefined ? `[Image #${n}]` : undefined, timestamp });
      });
    }

    for (const b of content) {
      if (!b || typeof b !== "object") continue;

      if (b.type === "tool_use" && typeof b.id === "string") {
        const tool = String(b.name ?? "");
        const path = typeof b.input?.file_path === "string" ? b.input.file_path : undefined;
        const command = tool === "Bash" && typeof b.input?.command === "string" ? b.input.command : undefined;
        const cwd = typeof d.cwd === "string" ? d.cwd : undefined;
        const mcp = tool.startsWith("mcp__") && !path ? mcpPath(b.input) : undefined;
        const sent = tool === "SendUserFile" && Array.isArray(b.input?.files)
          ? b.input.files.filter((f: unknown): f is string => typeof f === "string" && !!kindFromPath(f))
          : undefined;
        const caption = sent && typeof b.input?.caption === "string" ? b.input.caption : undefined;
        const other = !KNOWN_TOOLS.has(tool) && !tool.startsWith("mcp__") ? inputPaths(b.input) : undefined;
        this.pending.set(b.id, { tool, path, command, mcp, cwd, timestamp, sent, caption, other });
        // Escrituras: el archivo ya existe en disco tras la herramienta; avisamos al llegar el resultado.
        continue;
      }

      if (b.type === "tool_result" && typeof b.tool_use_id === "string") {
        const use = this.pending.get(b.tool_use_id);
        this.pending.delete(b.tool_use_id);
        this.stats.toolResults++;
        // Un comando puede fallar después de haber escrito el archivo (p. ej. un «| grep» final): ese sí se mira.
        if (b.is_error && !use?.command) continue;
        const tool = use?.tool ?? "?";
        const isMcp = tool.startsWith("mcp__");
        const images = Array.isArray(b.content)
          ? b.content.filter((x: any) => x?.type === "image" && x.source?.type === "base64")
          : [];

        if (images.length) {
          images.forEach((img: any, i: number) => {
            out.push({
              id: images.length > 1 ? `${b.tool_use_id}#${i}` : b.tool_use_id,
              kind: "image",
              path: use?.path ?? use?.mcp,
              data: img.source.data,
              mediaType: img.source.media_type,
              tool,
              action: isMcp ? "write" : "read", // una herramienta MCP que devuelve una imagen la ha generado
              timestamp: use?.timestamp ?? timestamp,
            });
          });
          continue;
        }

        if (use?.command) {
          const rel = use.cwd ? relativePathsInCommand(use.command).map((r) => resolveFrom(use.cwd!, r)) : [];
          [...new Set([...pathsInCommand(use.command), ...rel])].forEach((p, i) => {
            out.push({ id: `${b.tool_use_id}~${i}`, kind: kindFromPath(p)!, path: p, tool, action: "write", timestamp: use.timestamp ?? timestamp, doneAt: timestamp, guess: true });
          });
          continue;
        }

        // Herramientas MCP de imagen/vídeo: la ruta va en sus argumentos (output_path, save_to…) o en el texto del resultado.
        if (isMcp && use && !use.path) {
          const text = resultText(b.content);
          const rel = use.cwd ? relativePathsInCommand(text).map((r) => resolveFrom(use.cwd!, r)) : [];
          const mcpOwn = use.mcp ? [absolute(use.mcp, use.cwd)] : [];
          [...new Set([...mcpOwn, ...pathsInCommand(text), ...rel])].forEach((p, i) => {
            out.push({ id: `${b.tool_use_id}~${i}`, kind: kindFromPath(p)!, path: p, tool, action: "write", timestamp: use.timestamp ?? timestamp, doneAt: timestamp, guess: true });
          });
          continue;
        }

        // SendUserFile: lo que Claude ha decidido enseñarte. Suele ser un archivo que ya existía, así que no se filtra por fecha.
        if (use?.sent) {
          const failed = undeliveredPaths(resultText(b.content), d.toolUseResult);
          use.sent.forEach((f, i) => {
            if (failed.has(f)) return; // no le llegó: enseñarlo como «te lo ha mandado» sería mentir
            const p = absolute(f, use.cwd);
            out.push({ id: use.sent!.length > 1 ? `${b.tool_use_id}~${i}` : b.tool_use_id, kind: kindFromPath(p)!, path: p, tool, action: "sent", caption: use.caption, timestamp: use.timestamp ?? timestamp });
          });
          continue;
        }

        // Respaldo para herramientas nuevas que Visor aún no conoce: si traen una ruta multimedia y el archivo
        // se acaba de tocar, se enseña (como las rutas sacadas de comandos).
        if (use?.other?.length) {
          use.other.forEach((f, i) => {
            const p = absolute(f, use.cwd);
            out.push({ id: `${b.tool_use_id}~${i}`, kind: kindFromPath(p)!, path: p, tool, action: "write", timestamp: use.timestamp ?? timestamp, doneAt: timestamp, guess: true });
          });
          continue;
        }

        if (use?.path) {
          const kind = kindFromPath(use.path);
          if (!kind) continue;
          const action = WRITE_TOOLS.has(tool) ? "write" : tool === "Read" ? "read" : undefined;
          if (!action) continue;
          out.push({ id: b.tool_use_id, kind, path: use.path, tool, action, timestamp: use.timestamp ?? timestamp });
        }
      }
    }
    return out;
  }
}
