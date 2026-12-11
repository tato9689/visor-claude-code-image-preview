import * as vscode from "vscode";
import * as cp from "child_process";
import * as crypto from "crypto";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { MediaEvent, TranscriptParser, kindFromPath } from "./parser";
import { JsonlTailer } from "./tailer";
import { encodeProjectDir, findSessions, projectsRoot, subagentFiles } from "./sessions";
import { VersionStore } from "./versions";
import { inlineLocalAssets } from "./htmlAssets";
import { reviewUrl, shouldAskForReview } from "./review";
import { suggestUrl } from "./feedback";
import { MAX_UPLOAD_BYTES, cleanMarks, decodeDataUrl, describeMark, ensureOutbox, ignoresAll, oneLine, plainName, safeStem, shellSafe, sniffImage, stamp, writeUnique } from "./outbox";

const t = vscode.l10n.t;

/** Salida «Visor» para las funciones sueltas (envío a Claude); la conecta el panel al crearse. */
let visorLog: (msg: string) => void = () => {};

const POLL_MS = 700;           // cada cuánto mira si el historial ha crecido
const SESSION_CHECK_MS = 4000; // cada cuánto mira si hay una sesión (o un subagente) más nuevo
const MAX_INLINE_BYTES = 15 * 1024 * 1024;
const MAX_ITEMS = 500;         // tope en memoria para sesiones muy largas
const SNAPSHOT_DAYS = 30;

export function activate(ctx: vscode.ExtensionContext) {
  const provider = new PreviewProvider(ctx);
  const pathOf = (arg: any): string | undefined => (typeof arg?.path === "string" ? arg.path : undefined);
  ctx.subscriptions.push(
    vscode.window.registerWebviewViewProvider("visor.panel", provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand("visor.clear", () => provider.clear()),
    vscode.commands.registerCommand("visor.togglePause", () => provider.togglePause()),
    vscode.commands.registerCommand("visor.suggest", () =>
      vscode.env.openExternal(vscode.Uri.parse(suggestUrl(String(ctx.extension.packageJSON.version), vscode.env.appName, process.platform))),
    ),
    // Menú de clic derecho sobre una tarjeta: VS Code pasa el data-vscode-context de la tarjeta.
    vscode.commands.registerCommand("visor.askChange", (arg) => {
      const p = pathOf(arg);
      if (p) sendToClaude(quotePath(p) + " ", p);
    }),
    vscode.commands.registerCommand("visor.copyPath", (arg) => {
      const p = pathOf(arg);
      if (p) copyPath(p);
    }),
    vscode.commands.registerCommand("visor.openFile", (arg) => {
      const p = pathOf(arg);
      if (p) vscode.commands.executeCommand("vscode.open", vscode.Uri.file(p));
    }),
    { dispose: () => provider.dispose() },
  );
  // Para la prueba automática: qué tiene el panel ahora mismo, y abrir cosas sin ratón. Solo en pruebas: en uso normal,
  // otra extensión (o un launch.json) podría usarlos para escribir en la terminal.
  if (ctx.extensionMode === vscode.ExtensionMode.Test) {
    ctx.subscriptions.push(
      vscode.commands.registerCommand("visor._state", () => provider.debugState()),
      vscode.commands.registerCommand("visor._ui", (msg) => provider.debugUi(msg)),
    );
  }
}

export function deactivate() {}

interface Source {
  tailer: JsonlTailer;
  parser: TranscriptParser;
  sub: boolean; // historial de un subagente
}

class PreviewProvider implements vscode.WebviewViewProvider {
  private view?: vscode.WebviewView;
  private mainFile?: string;
  private sessionDir?: string;
  private sessionOwn = true;
  private readError?: string;
  private ready = false; // el panel ya escucha mensajes
  private out = vscode.window.createOutputChannel("Visor");
  private sources = new Map<string, Source>();
  private timers: NodeJS.Timeout[] = [];
  private paused = false;
  private items: MediaEvent[] = [];
  private versions: VersionStore;
  private caps: Record<string, string> = {};
  private lastSound?: string;
  private mediaState?: unknown; // solo para la prueba automática

  constructor(private ctx: vscode.ExtensionContext) {
    visorLog = (msg) => this.log(msg);
    this.versions = new VersionStore(vscode.Uri.joinPath(ctx.globalStorageUri, "versions").fsPath);
    this.versions.prune(SNAPSHOT_DAYS);
    if (ctx.globalState.get<number>("visor.firstSeen") === undefined) ctx.globalState.update("visor.firstSeen", Date.now());
  }

  /** Una sola petición de valoración, a quien ya la usa de verdad. Se marca como hecha ANTES de enseñarla: aunque la cierre sin mirar, no vuelve. */
  private countForReview(n: number) {
    if (n === 0) return;
    const g = this.ctx.globalState;
    const liveCount = (g.get<number>("visor.liveCount") ?? 0) + n;
    g.update("visor.liveCount", liveCount);
    if (!vscode.workspace.getConfiguration("visor").get<boolean>("askForReview", true)) return;
    const state = { firstSeen: g.get<number>("visor.firstSeen"), liveCount, asked: g.get<boolean>("visor.reviewAsked") === true };
    if (!shouldAskForReview(state, Date.now())) return;
    g.update("visor.reviewAsked", true);
    const rate = t("Rate Visor");
    vscode.window
      .showInformationMessage(t("Enjoying Visor? A quick rating helps other people find it. This is the only time it asks."), rate, t("No thanks"))
      .then((choice) => {
        if (choice === rate) vscode.env.openExternal(vscode.Uri.parse(reviewUrl(vscode.env.appName)));
      });
  }

  resolveWebviewView(view: vscode.WebviewView) {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      // Claude puede leer o generar archivos en cualquier sitio del disco.
      localResourceRoots: [...diskRoots(), this.ctx.extensionUri, this.ctx.globalStorageUri],
    };
    // Lo que se manda antes de que el panel cargue su script se pierde (en un equipo lento, el historial entero):
    // se espera a su «ready» para conectar, y se vuelve a conectar si el panel se recarga.
    this.ready = false;
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    this.timers.push(setInterval(() => this.poll(), POLL_MS));
    this.timers.push(setInterval(() => { try { this.checkSession(); } catch { /* se reintenta en el siguiente tick */ } }, SESSION_CHECK_MS));
    view.onDidDispose(() => this.dispose());
  }

  dispose() {
    this.timers.forEach(clearInterval);
    this.timers = [];
  }

  clear() {
    this.items = [];
    this.post({ type: "clear" });
  }

  togglePause() {
    this.paused = !this.paused;
    this.post({ type: "paused", value: this.paused });
  }

  debugState() {
    return {
      session: this.mainFile,
      sources: [...this.sources.keys()],
      items: this.items.map((e) => ({ id: e.id, kind: e.kind, path: e.path, sub: !!e.sub, action: e.action })),
      caps: this.caps,
      lastSound: this.lastSound,
      mediaState: this.mediaState,
      annotReady: this.annotReady,
      language: vscode.env.language,
      sample: t("Today"),
    };
  }

  debugUi(msg: any) {
    if (msg?.target === "viewer") this.viewer?.webview.postMessage({ ...msg, type: "debugAnnot" });
    else this.post({ type: "debug", ...msg });
  }

  private workspacePaths(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  }

  private log(msg: string) {
    this.out.appendLine(`[${new Date().toLocaleTimeString()}] ${msg}`);
  }

  /** Se engancha a las sesiones activas del proyecto (y a sus subagentes) y carga sus últimos elementos. */
  private connect() {
    try {
      this.connectOnce();
    } catch (err) {
      // Sin sessionDir, checkSession lo vuelve a intentar en unos segundos.
      this.sources.clear();
      this.mainFile = this.sessionDir = undefined;
      this.log(`Could not read the session: ${(err as Error).message}`);
      this.post({ type: "status", text: t("Can't read the Claude session yet ({0}). Retrying…", (err as Error).message) });
    }
  }

  private connectOnce() {
    const info = { skipped: 0 };
    const s = findSessions(this.workspacePaths(), Date.now(), info);
    this.sources.clear();
    this.mainFile = this.sessionDir = undefined;
    if (!s) {
      this.post({ type: "notice", text: "" });
      this.post({ type: "status", text: info.skipped
        ? t("No Claude session in this project. The only other ones are automated (claude -p) or in temporary folders, so Visor doesn't follow them.")
        : t("No Claude Code sessions yet.") });
      this.log(`No Claude Code sessions to follow in ${projectsRoot()}${info.skipped ? ` (${info.skipped} projects skipped: only automated or temporary sessions)` : ""}`);
      return;
    }
    const events: MediaEvent[] = [];
    for (const main of s.files) {
      for (const f of [main, ...subagentFiles(main)]) events.push(...this.addSource(f, f !== main));
    }
    this.mainFile = s.main;
    this.sessionDir = s.dir;
    this.sessionOwn = s.own;
    // Los subagentes y las otras sesiones corren en paralelo: se ordena todo por hora.
    events.sort((a, b) => (a.timestamp ?? "").localeCompare(b.timestamp ?? ""));
    const max = vscode.workspace.getConfiguration("visor").get<number>("maxItems", 60);
    this.versions.reset();
    this.items = events.slice(-max);
    this.post({ type: "reset", items: this.items.map((e) => this.safeView(e)), session: path.basename(s.main, ".jsonl") });
    this.post({ type: "notice", text: s.own ? "" : t("No Claude session in this project yet. Showing the latest one, from {0}.", s.project ?? path.basename(s.dir)) });
    const stats = this.totalStats();
    if (!s.own && info.skipped) this.log(`Skipped ${info.skipped} projects with only automated (claude -p / SDK) or temporary-folder sessions.`);
    this.log(`${s.own ? "Following this project's sessions" : "No session in this project; showing the latest from another one"}: ${s.files.map((f) => path.basename(f)).join(", ")} (${s.dir}). ` +
      `${stats.lines} lines, ${stats.toolResults} tool results, ${events.length} media files${stats.badJson ? `, ${stats.badJson} unreadable lines` : ""}.`);
    this.explainIfEmpty();
  }

  private totalStats() {
    const tot = { lines: 0, badJson: 0, toolResults: 0, events: 0 };
    for (const src of this.sources.values()) for (const k of Object.keys(tot) as (keyof typeof tot)[]) tot[k] += src.parser.stats[k];
    return tot;
  }

  /** Si Claude ha usado muchas herramientas y nada es multimedia reconocible, decirlo en vez de seguir «esperando». */
  private explainIfEmpty() {
    const st = this.totalStats();
    if (this.items.length === 0 && st.toolResults >= 10) {
      this.post({ type: "status", text: t("Claude has used {0} tools in this session, but none with images, video, audio, HTML or PDF that Visor recognizes. Details in Output → Visor.", st.toolResults) });
    }
  }

  /** Empieza a seguir un historial y devuelve lo que ya tenía. */
  private addSource(file: string, sub: boolean): MediaEvent[] {
    const src: Source = { tailer: new JsonlTailer(file), parser: new TranscriptParser(), sub };
    this.sources.set(file, src);
    src.tailer.start(false);
    return this.read(src);
  }

  private read(src: Source): MediaEvent[] {
    const events = src.tailer.readNew().flatMap((l) => src.parser.parseLine(l)).filter(keepGuess);
    // «~/…» o «/c/…» de Git Bash (p. ej. en SendUserFile) se abren donde de verdad están.
    for (const e of events) if (e.path) e.path = localPath(e.path);
    if (src.sub) events.forEach((e) => (e.sub = true));
    for (const e of events) if (e.action === "pasted" && !e.path) e.path = this.savedPastes.get(e.id);
    return events.filter((e) => !(e.action === "pasted" && e.data && this.ownHashes.has(sha1(Buffer.from(e.data, "base64")))));
  }

  private checkSession() {
    if (this.paused || !this.ready) return;
    const s = findSessions(this.workspacePaths());
    if (!s) return;
    // Otra carpeta (p. ej. ha aparecido la sesión de este proyecto): se empieza de cero.
    if (s.dir !== this.sessionDir || s.own !== this.sessionOwn) return this.connect();
    this.mainFile = s.main;
    // Misma carpeta: una sesión nueva (otro Claude, o /clear) se añade sin vaciar el panel.
    for (const main of s.files) {
      for (const f of [main, ...subagentFiles(main)]) {
        if (!this.sources.has(f)) {
          this.log(`Also following ${path.basename(f)}`);
          this.emit(this.addSource(f, f !== main));
        }
      }
    }
  }

  private poll() {
    if (this.paused || !this.ready) return;
    for (const [file, src] of this.sources) {
      try {
        this.emit(this.read(src));
        if (this.readError === file) {
          this.readError = undefined;
          this.post({ type: "status", text: "" });
        }
      } catch (err) {
        if (this.readError !== file) this.log(`Can't read ${file}: ${(err as Error).message}`);
        this.readError = file;
        this.post({ type: "status", text: t("Can't read {0}: {1}", path.basename(file), (err as Error).message) });
      }
    }
  }

  private emit(events: MediaEvent[]) {
    for (const e of events) {
      this.items.push(e);
      this.post({ type: "add", item: this.safeView(e) });
    }
    if (this.items.length > MAX_ITEMS) this.items.splice(0, this.items.length - MAX_ITEMS);
    this.countForReview(events.length);
  }

  /** toView sin que un archivo raro (borrado a medias, ilegible) se lleve por delante el resto del lote. */
  private safeView(e: MediaEvent) {
    try {
      return this.toView(e);
    } catch {
      return { id: e.id, kind: e.kind, path: e.path, name: e.path ? path.basename(e.path) : "?", action: e.action, tool: e.tool, timestamp: e.timestamp, sub: !!e.sub, missing: true };
    }
  }

  /** Prepara un elemento para el panel. Las imágenes van por su copia guardada: así cada versión tiene su URL y no sale la vieja de caché. */
  private toView(e: MediaEvent) {
    const webview = this.view!.webview;
    const uri = (f: string) => webview.asWebviewUri(vscode.Uri.file(f)).toString();
    let src: string | undefined;
    let versions: { src: string; timestamp?: string }[] = [];
    let missingText: string | undefined;
    let size: number | undefined;

    if (e.kind === "image" || e.kind === "svg") {
      const r = e.data ? { bytes: Buffer.from(e.data, "base64") } : e.path ? readMedia(e.path) : {};
      const bytes = r.bytes;
      if (r.problem === "big" && e.path) {
        // Demasiado grande para copiarla y guardar versiones: se enseña directamente del disco.
        const mtime = fs.statSync(e.path).mtimeMs;
        src = webview.asWebviewUri(vscode.Uri.file(e.path)).with({ query: `v=${Math.round(mtime)}` }).toString();
      } else if (r.problem === "unreadable") {
        missingText = t("Can't read the file ({0})", r.detail ?? "");
      }
      if (bytes && e.path) {
        const list = this.versions.record(e.path, bytes, e.timestamp);
        if (list) {
          versions = list.map((v) => ({ src: uri(v.file), timestamp: v.timestamp }));
          src = versions[versions.length - 1]?.src;
        } else {
          src = `data:${e.mediaType ?? (e.kind === "svg" ? "image/svg+xml" : mimeFromPath(e.path))};base64,${bytes.toString("base64")}`;
        }
      }
      if (!src && e.data && e.mediaType) src = `data:${e.mediaType};base64,${e.data}`;
      else if (!src && bytes && e.kind === "svg") src = `data:image/svg+xml;base64,${bytes.toString("base64")}`;
    } else if ((e.kind === "video" || e.kind === "audio") && e.path && fs.existsSync(e.path)) {
      const st = fs.statSync(e.path);
      src = webview.asWebviewUri(vscode.Uri.file(e.path)).with({ query: `v=${Math.round(st.mtimeMs)}` }).toString();
      size = st.size;
    }
    // Un PDF no se pinta en el panel: basta con saber que sigue ahí para ofrecer abrirlo.
    const present = e.kind === "pdf" && !!e.path && fs.existsSync(e.path);

    return {
      id: e.id,
      kind: e.kind,
      path: e.path,
      name: e.path ? path.basename(e.path) : e.caption ?? t("(image without file)"),
      action: e.action,
      tool: e.tool,
      timestamp: e.timestamp,
      sub: !!e.sub,
      // En las imágenes pegadas en el chat, «[Image #N]» ya es el nombre.
      caption: e.action === "pasted" && !e.path ? undefined : e.caption,
      canSave: e.action === "pasted" && !e.path && !!e.data,
      src,
      size,
      versions: versions.length > 1 ? versions : undefined,
      missing: !src && e.kind !== "html" && !present,
      missingText,
    };
  }

  private onMessage(m: any) {
    const p = typeof m?.path === "string" ? m.path : undefined;
    switch (m?.type) {
      case "ready":
        this.ready = true;
        this.connect();
        break;
      case "open":
        if (p) vscode.commands.executeCommand("vscode.open", vscode.Uri.file(p));
        break;
      case "copyPath":
        if (p) copyPath(p);
        break;
      case "reveal":
        if (p) vscode.commands.executeCommand("revealInExplorer", vscode.Uri.file(p));
        break;
      case "openPdf":
        if (p) openPdf(p);
        break;
      case "openHtml":
        if (p) openHtmlPanel(p);
        break;
      case "ask":
        if (p) sendToClaude(quotePath(p) + " ", p);
        break;
      case "pick":
        if (p) sendToClaude(t("Keep this one: {0}", quotePath(p)));
        break;
      case "upload":
        void this.saveUpload(m);
        break;
      case "uploadRejected":
        this.rejected(String(m.names ?? ""));
        break;
      case "uploadFailed":
        this.log(`The panel couldn't read: ${oneLine(m.names, 300)}`);
        vscode.window.showWarningMessage(t("Couldn't read that image."));
        break;
      case "savePasted":
        if (typeof m.id === "string") this.savePasted(m.id);
        break;
      case "withSound":
        if (p && typeof m.id === "string") void this.withSound(m.id, p); // withSound captura sus propios errores
        break;
      case "view":
        this.showInViewer(m);
        break;
      case "caps":
        if (m.caps && typeof m.caps === "object") this.caps = m.caps;
        break;
      case "mediaState":
        this.mediaState = m.state;
        break;
    }
  }

  /** Conversiones en marcha: dos tarjetas del mismo archivo (o un clic doble) comparten la misma, no compiten por el temporal. */
  private converting = new Map<string, Promise<string>>();

  /**
   * VS Code no trae el decodificador de audio AAC (el de casi todos los .mp4 y los .m4a): el vídeo se ve pero no suena.
   * Con ffmpeg se pasa el audio a Opus sin tocar la imagen (segundos, no recodifica el vídeo). Un audio suelto sale
   * como MP3 (o FLAC si este ffmpeg no trae el codificador de MP3): son los formatos que VS Code sí reproduce; Opus en .ogg, no.
   * Pase lo que pase, el panel recibe «videoSrc» o «soundFailed»: el botón nunca se queda en «Preparando…».
   */
  private async withSound(id: string, file: string) {
    try {
      const out = await this.playableCopy(file);
      this.lastSound = out;
      const src = this.view?.webview.asWebviewUri(vscode.Uri.file(out)).toString();
      this.post({ type: "videoSrc", id, src });
    } catch (err: any) {
      const gone = err?.code === "GONE";
      const noFfmpeg = err?.code === "NO_FFMPEG";
      const detail = gone ? t("The file is no longer on disk.") : noFfmpeg ? t("ffmpeg is not installed") : String(err?.message ?? err).slice(0, 300);
      this.log(`Couldn't make ${file} playable: ${String(err?.message ?? err)}`);
      this.post({ type: "soundFailed", id, text: detail });
      if (noFfmpeg) return this.noFfmpeg(file);
      if (!gone) vscode.window.showErrorMessage(t("Couldn't prepare the sound: {0}", plainName(detail, 300)));
    }
  }

  private async playableCopy(file: string): Promise<string> {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      throw Object.assign(new Error("gone"), { code: "GONE" });
    }
    const audioOnly = kindFromPath(file) === "audio";
    // Audio: solo la primera pista (MP3 y FLAC no admiten varias; un .m4a/.mka puede traer más).
    const streams = audioOnly ? ["-vn", "-map", "0:a:0"] : ["-map", "0:v?", "-map", "0:a?", "-c:v", "copy"];
    const tries = audioOnly
      ? [{ ext: ".mp3", codec: ["-c:a", "libmp3lame", "-q:a", "2"] }, { ext: ".flac", codec: ["-c:a", "flac"] }]
      : [{ ext: ".mp4", codec: ["-c:a", "libopus", "-b:a", "128k"] }, { ext: ".mp4", codec: ["-c:a", "opus", "-b:a", "128k", "-strict", "-2"] }];
    const key = crypto.createHash("sha1").update(`${file}|${st.size}|${st.mtimeMs}`).digest("hex");
    const dir = vscode.Uri.joinPath(this.ctx.globalStorageUri, "audio").fsPath;
    const done = tries.map((v) => path.join(dir, key + v.ext)).find((f) => fs.existsSync(f));
    if (done) return done;
    const running = this.converting.get(key);
    if (running) return running;
    const job = (async () => {
      fs.mkdirSync(dir, { recursive: true });
      const errors: string[] = [];
      for (const v of tries) {
        const dest = path.join(dir, key + v.ext);
        const tmp = `${dest}.${process.pid}-${Date.now()}.part${v.ext}`;
        try {
          // Solo archivos locales: un .mp3 que en realidad fuera una lista HLS no puede hacer que ffmpeg pida nada a la red.
          await run("ffmpeg", ["-y", "-v", "error", "-protocol_whitelist", "file", "-i", file, ...streams, ...v.codec, tmp], audioOnly ? 2 * 60 * 1000 : 5 * 60 * 1000);
        } catch (err: any) {
          try { fs.unlinkSync(tmp); } catch { /* no llegó a crearse */ }
          if (err?.code === "ENOENT") throw Object.assign(new Error("ffmpeg not found"), { code: "NO_FFMPEG" });
          errors.push(`${v.codec[1]}: ${err?.message ?? err}`);
          this.log(`ffmpeg ${v.codec[1]} failed for ${file}: ${err?.message ?? err}${v === tries[tries.length - 1] ? "" : " — trying the next encoder"}`);
          continue;
        }
        fs.renameSync(tmp, dest);
        return dest;
      }
      throw new Error(errors.join(" · "));
    })();
    this.converting.set(key, job);
    try {
      return await job;
    } finally {
      this.converting.delete(key);
    }
  }

  private async noFfmpeg(file: string) {
    const how =
      process.platform === "win32" ? t("open a terminal, run  winget install Gyan.FFmpeg  and restart VS Code") :
      process.platform === "darwin" ? t("run  brew install ffmpeg  in a terminal") :
      t("install it with your package manager (e.g.  sudo apt install ffmpeg)");
    const outside = vscode.env.remoteName ? undefined : t("Open with the system player");
    const pick = await vscode.window.showWarningMessage(
      t("To hear the sound inside VS Code you need ffmpeg: {0}.", how),
      ...(outside ? [outside] : []),
    );
    if (pick === outside) vscode.env.openExternal(vscode.Uri.file(file));
  }

  private viewer?: vscode.WebviewPanel;
  private annotReady = false; // solo para la prueba automática
  /** Huellas de las imágenes que ha guardado Visor: si Claude Code convierte su ruta en un [Image #N], no se enseña dos veces. */
  private ownHashes = new Set<string>();
  /** Imágenes del chat ya guardadas como archivo (id → ruta), para no ofrecer guardarlas otra vez al recargar. */
  private savedPastes = new Map<string, string>();
  private warnedIgnore = new Set<string>();
  private viewerMsg?: unknown; // lo último que se pidió enseñar: si la pestaña se recarga, lo vuelve a pedir

  // ---------- de la persona a Claude ----------

  /**
   * Carpeta de lo que se le manda a Claude: «.visor» en el proyecto de la sesión que se sigue; sin proyecto abierto,
   * una carpeta temporal solo para este usuario. El ajuste es de ámbito «machine»: un repositorio no puede cambiarlo.
   */
  private outbox(): { dir: string; temp: boolean } {
    let rel = vscode.workspace.getConfiguration("visor").get<string>("saveFolder", ".visor") || ".visor";
    if (rel === "~" || rel.startsWith("~/")) rel = path.join(os.homedir(), rel.slice(1));
    if (path.isAbsolute(rel)) return { dir: ensureOutbox(rel), temp: false }; // lo ha puesto el usuario en sus propios ajustes
    const folders = this.workspacePaths();
    // Con varias carpetas abiertas, la de la sesión que se sigue (ahí es donde Claude lee sin pedir permiso).
    const ws = folders.find((f) => this.sessionDir && encodeProjectDir(f) === path.basename(this.sessionDir)) ?? folders[0];
    if (!ws) return { dir: ensureOutbox(path.join(os.tmpdir(), `visor-${os.userInfo().username}`), undefined, true), temp: true };
    const dir = ensureOutbox(path.join(ws, rel), ws);
    if (!ignoresAll(dir) && !this.warnedIgnore.has(dir)) {
      this.warnedIgnore.add(dir);
      this.log(`${dir}/.gitignore doesn't ignore everything`);
      vscode.window.showWarningMessage(t("{0} has its own .gitignore that doesn't ignore everything: the images you send to Claude could end up in a commit.", plainName(dir, 300)));
    }
    return { dir, temp: false };
  }

  private writeOwn(stem: string, ext: string, bytes: Buffer): string {
    const box = this.outbox();
    const file = writeUnique(box.dir, stem, ext, bytes, box.temp ? 0o600 : undefined);
    this.ownHashes.add(sha1(bytes));
    return file;
  }

  /** Una imagen nueva hecha por Visor (captura, copia anotada) sale arriba del todo en el panel. */
  private showOwn(file: string) {
    this.emit([{ id: `own:${file}:${Date.now()}`, kind: "image", path: file, tool: "Visor", action: "pasted", timestamp: new Date().toISOString() }]);
  }

  /**
   * Capturas pegadas (Ctrl+V) o arrastradas al panel, todas de una vez: se guardan en el servidor y sus rutas van a Claude
   * en una sola frase (de una en una, con el portapapeles solo quedaría la última).
   */
  private async saveUpload(m: any) {
    const files: any[] = Array.isArray(m?.files) ? m.files.slice(0, 20) : [];
    const saved: string[] = [];
    const rejected: string[] = [];
    for (const f of files) {
      const bytes = decodeDataUrl(f?.data);
      const ext = bytes && sniffImage(bytes);
      const name = plainName(f?.name) || "?";
      if (!bytes || !ext) {
        rejected.push(name);
        continue;
      }
      if (bytes.length > MAX_UPLOAD_BYTES) {
        this.log(`Rejected ${name}: ${bytes.length} bytes`);
        vscode.window.showWarningMessage(t("That image is too big to send ({0} MB; the limit is {1} MB).", Math.round(bytes.length / 1048576), MAX_UPLOAD_BYTES / 1048576));
        continue;
      }
      try {
        // El portapapeles las llama todas «image.png»: entonces mejor «screenshot» y la hora.
        const given = typeof f.name === "string" && !/^image\.(png|jpe?g|gif|webp|bmp)$/i.test(f.name) ? safeStem(f.name) : "screenshot";
        const file = this.writeOwn(`${given}-${stamp()}`, ext, bytes);
        this.log(`Saved ${bytes.length} bytes from the panel to ${file}`);
        this.showOwn(file);
        saved.push(file);
      } catch (err) {
        this.log(`Couldn't save ${name}: ${(err as Error).message}`);
        vscode.window.showErrorMessage(t("Couldn't save the image: {0}", plainName((err as Error).message, 300)));
        break; // la carpeta falla igual para las demás
      }
    }
    if (rejected.length) this.rejected(rejected.join(", "));
    if (saved.length) await sendToClaude(saved.map(quotePath).join(" ") + " ", saved.length === 1 ? saved[0] : undefined);
  }

  private rejected(names: string) {
    this.log(`Not an image Visor can send: ${names}`);
    vscode.window.showWarningMessage(t("Visor only sends images to Claude (PNG, JPEG, GIF, WebP or BMP). Skipped: {0}", plainName(names, 300)));
  }

  /** Imagen pegada en el chat de Claude ([Image #N]): Claude Code solo la guarda en una carpeta temporal. Se guarda como archivo y la tarjeta pasa a ser normal. */
  private savePasted(id: string) {
    const e = this.items.find((x) => x.id === id);
    if (!e?.data || e.path) return; // ya guardada (doble clic)
    const bytes = Buffer.from(e.data, "base64");
    const ext = sniffImage(bytes);
    if (!ext || bytes.length > MAX_UPLOAD_BYTES) return this.rejected(e.caption ?? id);
    try {
      const n = /#(\d+)/.exec(e.caption ?? "")?.[1];
      e.path = this.writeOwn(`${n ? "image-" + n : "pasted"}-${stamp()}`, ext, bytes);
    } catch (err) {
      this.log(`Couldn't save pasted image ${e.caption ?? id}: ${(err as Error).message}`);
      vscode.window.showErrorMessage(t("Couldn't save the image: {0}", plainName((err as Error).message, 300)));
      return;
    }
    this.savedPastes.set(id, e.path);
    this.log(`Saved pasted image ${e.caption ?? id} to ${e.path}`);
    this.post({ type: "replace", id, item: this.safeView(e) });
    copyPath(e.path);
  }

  /**
   * El lienzo del visor no puede exportar una imagen servida desde el disco (otro origen): para anotarla se le pasa
   * como data:. Primero la imagen tal como la trae el historial (la que se ve en la tarjeta); si no, el archivo.
   * Solo imágenes que están en el panel, no cualquier ruta.
   */
  private annotateSrc(r: any): { src?: string; reason?: string } {
    const e = this.items.find((x) => x.id === r?.itemId) ?? this.items.find((x) => typeof r?.path === "string" && x.path === r.path);
    if (!e) return { reason: t("The file is no longer on disk.") };
    if (e.data) return { src: `data:${e.mediaType ?? "image/png"};base64,${e.data}` };
    if (!e.path) return { reason: t("The file is no longer on disk.") };
    const got = readMedia(e.path);
    if (!got.bytes) {
      this.log(`Can't annotate ${e.path}: ${got.problem}${got.detail ? " " + got.detail : ""}`);
      return { reason: got.problem === "big" ? t("It's too big to annotate (over {0} MB).", MAX_INLINE_BYTES / 1048576) : got.problem === "gone" ? t("The file is no longer on disk.") : t("Can't read the file ({0})", got.detail ?? "") };
    }
    const mime = kindFromPath(e.path) === "svg" ? "image/svg+xml" : mimeFromPath(e.path);
    return { src: `data:${mime};base64,${got.bytes.toString("base64")}` };
  }

  /**
   * Copia anotada: se guarda junto a las capturas y a Claude le llega la ruta con cada marca, su posición y su nota.
   * Devuelve cómo le ha llegado (o «failed»), para que el visor no diga «enviado» si no lo está.
   */
  private async saveAnnotated(r: any): Promise<Delivery | "failed"> {
    try {
      const bytes = decodeDataUrl(r?.png);
      const ext = bytes && sniffImage(bytes);
      const w = Number(r?.w);
      const h = Number(r?.h);
      const scale = Math.max(1, Math.min(64, Math.round(Number(r?.scale) || 1)));
      if (!bytes || (ext !== "png" && ext !== "jpg") || !(w > 0 && h > 0)) {
        this.log(`Annotated image rejected: ${bytes ? `${bytes.length} bytes, ${ext ?? "unknown format"}` : "no data"}, ${w}×${h}`);
        vscode.window.showErrorMessage(t("The annotated image is too big or damaged."));
        return "failed";
      }
      if (bytes.length > MAX_UPLOAD_BYTES) {
        vscode.window.showWarningMessage(t("That image is too big to send ({0} MB; the limit is {1} MB).", Math.round(bytes.length / 1048576), MAX_UPLOAD_BYTES / 1048576));
        return "failed";
      }
      const source = typeof r.path === "string" ? r.path : undefined;
      const marks = cleanMarks(r.marks, w, h);
      const note = oneLine(r.note, 2000);
      const file = this.writeOwn(`${safeStem(source ? path.basename(source) : String(r.name ?? ""))}-notes-${stamp()}`, ext, bytes);
      this.log(`Saved annotated copy (${marks.length} marks, ×${scale}) to ${file}`);
      this.showOwn(file);
      const words = { box: t("box"), arrow: t("arrow"), pin: t("point") };
      const of = source ? quotePath(source) : oneLine(r.name, 80).replace(/['"`$\\]/g, "");
      const size = `${Math.round(w)}×${Math.round(h)}`;
      let text = quotePath(file) + " " + (scale > 1
        ? t("Annotated copy of {0} ({1} px, enlarged ×{2}; positions are in the original's pixels).", of, size, scale)
        : t("Annotated copy of {0} ({1} px).", of, size));
      if (marks.length) text += " " + marks.map((m) => describeMark(m, words)).join("; ") + ".";
      if (note) text += " " + note;
      return await sendToClaude(text + " ", file);
    } catch (err) {
      this.log(`Couldn't save the annotated copy: ${(err as Error).message}`);
      vscode.window.showErrorMessage(t("Couldn't save the image: {0}", plainName((err as Error).message, 300)));
      return "failed";
    }
  }

  /** Visor grande en una pestaña del editor; se reutiliza la misma pestaña. */
  private showInViewer(m: any) {
    const title = m.mode === "annotate" ? t("Annotate · {0}", m.item?.name ?? "") : m.mode === "grid" ? t("Compare variants") : m.mode === "compare" ? t("Before / after · {0}", m.item?.name ?? "") : m.item?.name ?? "Visor";
    const msg = { type: m.mode, item: m.item, items: m.items };
    this.viewerMsg = msg;
    this.annotReady = false;
    if (this.viewer) {
      this.viewer.title = title;
      this.viewer.reveal(vscode.ViewColumn.Active, false);
      this.viewer.webview.postMessage(msg);
      return;
    }
    const panel = vscode.window.createWebviewPanel("visor.viewer", title, vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [...diskRoots(), this.ctx.extensionUri, this.ctx.globalStorageUri],
    });
    this.viewer = panel;
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, "media", "icon.svg");
    const media = (...f: string[]) => panel.webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, "media", ...f));
    const nonce = makeNonce();
    const csp = panel.webview.cspSource;
    panel.webview.html = `<!doctype html><html lang="${vscode.env.language}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${csp} data:; media-src ${csp}; font-src ${csp}; style-src ${csp}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${media("codicons", "codicon.css")}">
<link rel="stylesheet" href="${media("viewer.css")}"></head>
<body data-i18n="${escapeHtml(JSON.stringify(viewerStrings()))}"><div id="viewer-bar"></div><div id="viewer-body"></div>
<script nonce="${nonce}" src="${media("viewer.js")}"></script></body></html>`;
    panel.webview.onDidReceiveMessage((r) => {
      if (r?.type === "viewerReady") panel.webview.postMessage(this.viewerMsg);
      else if (r?.type === "pick" && typeof r.path === "string") sendToClaude(t("Keep this one: {0}", quotePath(r.path)));
      else if (r?.type === "annotReady") this.annotReady = true;
      else if (r?.type === "annotateSrc") panel.webview.postMessage({ type: "annotateSrc", id: r.id, ...this.annotateSrc(r) });
      else if (r?.type === "annotated") {
        void this.saveAnnotated(r)
          .catch(() => "failed" as const)
          .then((how) => panel.webview.postMessage({ type: "annotatedDone", how }));
      }
    });
    panel.onDidDispose(() => (this.viewer = undefined));
  }

  private post(msg: unknown) {
    this.view?.webview.postMessage(msg);
  }

  private html(webview: vscode.Webview): string {
    const media = (...f: string[]) => webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, "media", ...f));
    const nonce = makeNonce();
    const src = webview.cspSource;
    return `<!doctype html><html lang="${vscode.env.language}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${src} data:; media-src ${src}; connect-src ${src}; font-src ${src}; style-src ${src}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${media("codicons", "codicon.css")}">
<link rel="stylesheet" href="${media("panel.css")}"></head>
<body data-i18n="${escapeHtml(JSON.stringify(panelStrings()))}">
<div id="toolbar">
  <div id="kinds" role="group" aria-label="${escapeHtml(t("Type"))}">
    <button data-kind="all" class="on">${escapeHtml(t("All"))}</button><button data-kind="image">${escapeHtml(t("Images"))}</button><button data-kind="video">${escapeHtml(t("Video"))}</button><button data-kind="audio">${escapeHtml(t("Audio"))}</button><button data-kind="doc" title="${escapeHtml(t("HTML and PDF"))}">${escapeHtml(t("Docs"))}</button>
  </div>
  <div class="row">
    <input id="search" type="search" placeholder="${escapeHtml(t("Search by name"))}">
    <button id="today" title="${escapeHtml(t("Only today's"))}"><i class="codicon codicon-calendar"></i> ${escapeHtml(t("Today"))}</button>
    <button id="pasteBtn" title="${escapeHtml(t("Send an image to Claude: paste it here (Ctrl+V) or drag it onto the panel holding Shift"))}" aria-label="${escapeHtml(t("Send an image to Claude"))}"><i class="codicon codicon-cloud-upload"></i></button>
  </div>
  <div id="selbar" hidden><span id="selcount"></span><button id="compare" class="primary"><i class="codicon codicon-layout"></i> ${escapeHtml(t("Compare"))}</button><button id="selclear" title="${escapeHtml(t("Clear selection"))}"><i class="codicon codicon-close"></i></button></div>
</div>
<div id="notice" hidden></div><div id="status"></div><div id="list"></div>
<div id="drophint"><i class="codicon codicon-cloud-upload"></i> ${escapeHtml(t("Drop an image to send it to Claude"))}</div>
<script nonce="${nonce}" src="${media("panel.js")}"></script></body></html>`;
  }
}

/** Cómo le ha llegado el texto a Claude: su terminal, otra terminal, su panel de chat, el portapapeles o nada. */
type Delivery = "terminal" | "shell" | "chat" | "clipboard" | "refused";

/**
 * Le pasa un texto a Claude sin pulsar Enter: el usuario termina la frase.
 * 1. La terminal donde corre el CLI de Claude (por sus procesos; si no se puede mirar, por su nombre).
 * 2. Si no, y está la extensión oficial (su panel de chat): la ruta como @-mención, o el texto por el portapapeles.
 * 3. Si no, la terminal activa (o la única), como hacía la 0.3.0, pero solo con textos que ningún shell pueda ejecutar.
 * 4. Si no, el portapapeles.
 * `file`: la ruta de la que va el texto, para poder mencionarla en el chat oficial.
 */
async function sendToClaude(text: string, file?: string): Promise<Delivery> {
  try {
    return await deliver(text, file);
  } catch (err) {
    visorLog(`Couldn't hand the text to Claude: ${(err as Error).message}`);
    return toClipboard(text, t("Couldn't reach Claude ({0}). The text is copied: paste it into Claude.", plainName((err as Error).message, 300)));
  }
}

async function deliver(text: string, file?: string): Promise<Delivery> {
  // Un salto de línea (u otro carácter de control) en un nombre de archivo equivaldría a pulsar Enter:
  // en una terminal normal podría ejecutar un comando. Esas rutas no se escriben nunca.
  if (/[\x00-\x1f\x7f]/.test(text)) {
    visorLog("Refused to type text with control characters");
    vscode.window.showWarningMessage(t("This file's path has odd characters (line breaks or control characters). For safety, I won't type it into the terminal."));
    return "refused";
  }
  const mode = vscode.workspace.getConfiguration("visor").get<string>("sendTo", "auto");
  if (mode === "clipboard") return toClipboard(text, t("Copied for Claude: paste it into the chat and finish the sentence."));
  const terms = vscode.window.terminals;
  // El CLI pone de título un resumen de la tarea, así que el nombre no basta: primero, la terminal que tiene Claude dentro.
  const claude = (await terminalRunningClaude(terms)) ?? terms.find((x) => /claude/i.test(x.name));
  if (claude && mode !== "chat") {
    claude.show(false);
    claude.sendText(text, false);
    return "terminal";
  }
  if (mode === "chat" || (mode === "auto" && officialChat())) {
    const how = await toOfficialChat(text, file);
    if (how) return how;
    if (mode === "chat") return toClipboard(text, t("Couldn't reach Claude's chat panel. The text is copied: paste it there."));
  }
  const term = vscode.window.activeTerminal ?? (terms.length === 1 ? terms[0] : undefined);
  if (!term) return toClipboard(text, t("Couldn't find Claude's terminal. The text is copied: paste it into the Claude chat."));
  // No se sabe si en esa terminal está Claude o un shell: un nombre de archivo raro (comillas, $, ;…) se podría ejecutar.
  if (!shellSafe(text)) {
    return toClipboard(text, t("The “{0}” terminal doesn't look like Claude's, and this text has characters a shell could run. It's copied instead: paste it into Claude.", plainName(term.name)));
  }
  term.show(false);
  term.sendText(text, false);
  vscode.window.setStatusBarMessage(t("Typed into the “{0}” terminal (no terminal is named “claude”)", plainName(term.name)), 6000);
  return "shell";
}

/**
 * La terminal en la que corre el CLI de Claude, mirando los procesos: un proceso «claude» que es el shell de la
 * terminal o desciende de él. Linux y macOS con ps; Windows con PowerShell. Si no se puede mirar, undefined.
 */
async function terminalRunningClaude(terms: readonly vscode.Terminal[]): Promise<vscode.Terminal | undefined> {
  if (!terms.length) return undefined;
  try {
    const win = process.platform === "win32";
    const out = win
      ? await runOut("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.ParentProcessId) $($_.Name)\" }"], 5000)
      : await runOut(fs.existsSync("/bin/ps") ? "/bin/ps" : "ps", ["-Ao", "pid=,ppid=,args="], 2000);
    const parent = new Map<number, number>();
    const claude: number[] = [];
    for (const line of out.split(/\r?\n/)) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
      if (!m) continue;
      parent.set(Number(m[1]), Number(m[2]));
      if (/(^|[\\/])claude(\.exe)?$/i.test(m[3])) claude.push(Number(m[1]));
    }
    if (!claude.length) return undefined;
    const shells = new Map<number, vscode.Terminal>();
    for (const term of terms) {
      const pid = await Promise.race([term.processId, new Promise<undefined>((r) => setTimeout(() => r(undefined), 500))]);
      if (pid) shells.set(pid, term);
    }
    for (const pid of claude) {
      // El propio proceso (si el shell hizo exec) o cualquiera de sus antepasados.
      for (let p: number | undefined = pid, i = 0; p && i < 12; p = parent.get(p), i++) {
        const term = shells.get(p);
        if (term) return term;
      }
    }
  } catch (err) {
    visorLog(`Couldn't list processes to find Claude's terminal: ${(err as Error).message}`);
  }
  return undefined;
}

function runOut(cmd: string, args: string[], timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    cp.execFile(cmd, args, { timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(String(out))));
  });
}

async function toClipboard(text: string, why: string): Promise<Delivery> {
  await vscode.env.clipboard.writeText(text);
  vscode.window.showInformationMessage(why);
  return "clipboard";
}

/** ¿Está la extensión oficial de Claude Code (la del panel de chat) funcionando en este VS Code? */
function officialChat(): boolean {
  return !!vscode.extensions.getExtension("anthropic.claude-code")?.isActive;
}

/**
 * Chat de la extensión oficial. Sus comandos no son una API pública: si fallan o cambian, se apunta y se usa otra vía.
 * Solo una ruta del proyecto → @-mención en su caja de texto (las de fuera las rechaza). Lo demás → portapapeles y se enfoca su caja.
 */
async function toOfficialChat(text: string, file?: string): Promise<Delivery | undefined> {
  try {
    const cmds = await vscode.commands.getCommands(true);
    const inProject = !!file && !!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file));
    if (file && inProject && text.trim() === quotePath(file) && cmds.includes("claude-vscode.addToChat")) {
      await vscode.commands.executeCommand("claude-vscode.addToChat", vscode.Uri.file(file));
      vscode.window.setStatusBarMessage(t("Added to Claude's chat"), 4000);
      return "chat";
    }
    if (!cmds.includes("claude-vscode.focus")) {
      visorLog("The Claude Code extension is running but has no claude-vscode.focus command");
      return undefined;
    }
    await vscode.env.clipboard.writeText(text);
    await vscode.commands.executeCommand("claude-vscode.focus");
    vscode.window.showInformationMessage(t("Copied for Claude's chat: paste it there (Ctrl+V / Cmd+V) and finish the sentence."));
    return "clipboard";
  } catch (err) {
    visorLog(`Claude Code's chat commands failed: ${(err as Error).message}`);
    return undefined;
  }
}

/**
 * Entre comillas simples si hace falta: si la terminal resulta ser un shell y no Claude, un nombre como
 * «$(algo).png» o «`algo`.png» no se ejecuta aunque el usuario pulse Enter.
 */
export function quotePath(p: string): string {
  if (/^[\w./~@+:=,\\-]+$/.test(p)) return p;
  return `'${p.replace(/'/g, `'\\''`)}'`;
}

/**
 * VS Code no pinta PDF por sí solo: en local se abre con el visor del sistema; en remoto (o si eso falla), en VS Code,
 * donde lo enseña una extensión de PDF si la hay.
 */
async function openPdf(p: string) {
  if (!vscode.env.remoteName && (await vscode.env.openExternal(vscode.Uri.file(p)))) return;
  await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(p));
}

function copyPath(p: string) {
  vscode.env.clipboard.writeText(p);
  vscode.window.setStatusBarMessage(t("Path copied"), 2000);
}

function run(cmd: string, args: string[], timeout = 5 * 60 * 1000): Promise<void> {
  return new Promise((resolve, reject) => {
    cp.execFile(cmd, args, { timeout, windowsHide: true }, (err, _out, stderr) => {
      if (err) {
        (err as any).message = stderr?.trim() || err.message;
        reject(err);
      } else resolve();
    });
  });
}

/**
 * HTML generado por Claude en un panel aparte, dentro de un iframe aislado. Sin scripts salvo que se pidan.
 * Las imágenes, CSS y scripts locales se embeben: el iframe no puede pedir archivos del disco.
 */
function openHtmlPanel(file: string) {
  const panel = vscode.window.createWebviewPanel("visor.html", path.basename(file), vscode.ViewColumn.Beside, {
    enableScripts: true, // solo para la barra; el iframe tiene su propio sandbox
  });
  let scripts = false;
  const render = () => {
    let content: string;
    const skipped: string[] = [];
    try {
      // Solo se embebe lo de su proyecto (o de su carpeta, si no está en ninguno).
      const root = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file))?.uri.fsPath ?? path.dirname(file);
      content = inlineLocalAssets(fs.readFileSync(file, "utf8"), path.dirname(file), root, skipped);
    } catch (err) {
      panel.webview.html = `<p>${escapeHtml(t("Can't open {0}: {1}", file, (err as Error).message))}</p>`;
      return;
    }
    // El iframe srcdoc hereda esta CSP: con scripts activados hay que abrirla.
    const nonce = makeNonce();
    const srcdoc = content.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
    panel.webview.html = `<!doctype html><html lang="${vscode.env.language}"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; frame-src 'self' about:; img-src https: data:; media-src https: data:; style-src 'unsafe-inline' https:; font-src https: data:; script-src ${scripts ? "'unsafe-inline' https:" : `'nonce-${nonce}'`};">
<style>html,body{margin:0;height:100%;display:flex;flex-direction:column;font:13px system-ui}
.bar{padding:6px 10px;display:flex;gap:10px;align-items:center;border-bottom:1px solid #8884}
.bar>span{flex:1}.warn{color:var(--vscode-editorWarning-foreground,#b58900);cursor:help}iframe{flex:1;border:0;background:#fff}</style></head><body>
<div class="bar"><span>${escapeHtml(scripts ? t("Scripts enabled") : t("Safe mode: no scripts"))}${missingNote(skipped)}</span>
<button id="r">${escapeHtml(t("Reload"))}</button><button id="t">${escapeHtml(scripts ? t("Disable scripts") : t("Enable scripts"))}</button></div>
<iframe sandbox="${scripts ? "allow-scripts" : ""}" srcdoc="${srcdoc}"></iframe>
<script nonce="${nonce}">const v=acquireVsCodeApi();document.getElementById('t').onclick=()=>v.postMessage('toggle');document.getElementById('r').onclick=()=>v.postMessage('reload');</script>
</body></html>`;
  };
  panel.webview.onDidReceiveMessage((m) => {
    if (m === "toggle") scripts = !scripts;
    if (m === "toggle" || m === "reload") render();
  });
  render();
}

/** «N archivos sin cargar», con la lista al pasar el ratón. */
function missingNote(skipped: string[]): string {
  const list = [...new Set(skipped)];
  if (!list.length) return "";
  const text = list.length === 1 ? t("1 local file not loaded") : t("{0} local files not loaded", list.length);
  const tip = t("Outside the project, missing, too big or not an allowed type:") + "\n" + list.slice(0, 20).join("\n");
  return ` · <span class="warn" title="${escapeHtml(tip)}">${escapeHtml(text)}</span>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!);
}

/**
 * Las rutas sacadas de comandos de terminal solo cuentan si el archivo existe y se tocó
 * alrededor del comando (si no, un simple `ls foto.png` llenaría el panel).
 */
/** «~/…» → carpeta del usuario; en Windows, «/c/Juegos/…» de Git Bash (la terminal de Claude) → «C:\\Juegos\\…». */
function localPath(p: string): string {
  let file = p.startsWith("~/") ? path.join(os.homedir(), p.slice(2)) : p;
  const gitBash = /^\/([a-zA-Z])\/(.*)$/.exec(file);
  if (process.platform === "win32" && gitBash) file = `${gitBash[1].toUpperCase()}:\\${gitBash[2]}`;
  return file === p ? p : path.normalize(file);
}

function keepGuess(e: MediaEvent): boolean {
  if (!e.guess) return true;
  if (!e.path) return false;
  const file = path.normalize(localPath(e.path));
  try {
    const st = fs.statSync(file);
    if (!st.isFile()) return false;
    // Tocado entre el inicio del comando y poco después de que acabara (un vídeo de Kling puede tardar
    // bastante más de 10 minutos). Lo de mucho antes es un archivo de entrada, no uno generado.
    const start = e.timestamp ? Date.parse(e.timestamp) : Date.now();
    const done = e.doneAt ? Date.parse(e.doneAt) : start;
    if (st.mtimeMs < start - 2 * 60 * 1000 || st.mtimeMs > Math.max(start, done) + 10 * 60 * 1000) return false;
    e.path = file;
    return true;
  } catch {
    return false;
  }
}

/** Raíces del disco: "/" en Linux/macOS; cada unidad (C:\\, D:\\…) en Windows. */
function diskRoots(): vscode.Uri[] {
  if (process.platform !== "win32") return [vscode.Uri.file("/")];
  const roots: vscode.Uri[] = [];
  for (let c = 65; c <= 90; c++) {
    const drive = `${String.fromCharCode(c)}:\\`;
    if (fs.existsSync(drive)) roots.push(vscode.Uri.file(drive));
  }
  return roots;
}

/** Lee una imagen para copiarla; si no se puede, dice por qué (no es lo mismo «borrada» que «sin permiso» o «enorme»). */
function readMedia(file: string): { bytes?: Buffer; problem?: "gone" | "big" | "unreadable"; detail?: string } {
  try {
    if (fs.statSync(file).size > MAX_INLINE_BYTES) return { problem: "big" };
    return { bytes: fs.readFileSync(file) };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? { problem: "gone" } : { problem: "unreadable", detail: code ?? (err as Error).message };
  }
}

function sha1(b: Buffer): string {
  return crypto.createHash("sha1").update(b).digest("hex");
}

function makeNonce(): string {
  return crypto.randomBytes(18).toString("base64").replace(/[+/=]/g, "");
}

function mimeFromPath(p: string): string {
  const ext = path.extname(p).slice(1).toLowerCase();
  return ({ jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", avif: "image/avif", bmp: "image/bmp", svg: "image/svg+xml" } as Record<string, string>)[ext] ?? "image/png";
}

/** Textos del panel lateral: el webview no puede llamar a l10n, así que se los pasa la extensión. */
function panelStrings(): Record<string, string> {
  return {
    selectToCompare: t("Select to compare"),
    subagent: t("subagent"),
    written: t("written"),
    read: t("read"),
    viewHtml: t("View rendered HTML"),
    fileGone: t("The file is no longer on disk"),
    cantShow: t("VS Code can't show this file (unsupported format or damaged file)"),
    change: t("Change"),
    changeTip: t("Types the path into Claude's chat so you can ask for a change"),
    beforeAfter: t("Before/after"),
    beforeAfterTip: t("Compare with the previous version"),
    sound: t("Sound"),
    soundTip: t("Play with sound"),
    open: t("Open"),
    copyPath: t("Copy path"),
    reveal: t("Reveal in Explorer"),
    noMatch: t("Nothing matches the filter."),
    oneSelected: t("1 selected (pick another)"),
    nSelected: t("{0} selected", "{0}"),
    preparing: t("Preparing…"),
    waiting: t("Waiting for Claude to read or generate something…"),
    cleared: t("Panel cleared."),
    paused: t("Paused"),
    withSound: t("With sound"),
    noSound: t("No sound"),
    soundFailed: t("Couldn't prepare the sound"),
    sent: t("sent to you"),
    openPdf: t("Open PDF"),
    convert: t("Make playable"),
    convertTip: t("VS Code can't play this format: convert a copy with ffmpeg"),
    pasted: t("pasted by you"),
    saveFile: t("Save as file"),
    saveFileTip: t("Claude Code only keeps pasted images in a temporary folder: save it in the project and copy its path"),
    annotate: t("Annotate"),
    annotateTip: t("Mark spots on the image and send it to Claude with your notes"),
    uploadFailed: t("Couldn't read that image."),
    noImageInClipboard: t("There's no image in the clipboard."),
    pasteHint: t("Click the panel and press Ctrl+V (Cmd+V on Mac) to send a screenshot, or drag an image onto it holding Shift (VS Code only hands dropped files to panels with Shift held)."),
  };
}

/** Textos del visor grande (pestaña del editor). */
function viewerStrings(): Record<string, string> {
  return {
    zoomOut: t("Zoom out"),
    zoomIn: t("Zoom in"),
    fit: t("Fit"),
    fitTip: t("Fit to screen"),
    crisp: t("Crisp pixels"),
    crispTip: t("View pixel art without smoothing"),
    versionTip: t("Version to compare with"),
    sideBySide: t("Side by side"),
    slide: t("Slide"),
    modeTip: t("Switch between slider and side by side"),
    before: t("before"),
    now: t("now"),
    dragTip: t("Drag to compare"),
    pick: t("Keep this one"),
    pickTip: t("Types it for Claude (you press Enter)"),
    variants: t("{0} variants · click one to enlarge", "{0}"),
    takes: t("{0} takes · press 1, 2, 3… to switch at the same moment", "{0}"),
    notPlayable: t("can't be played here: use “Make playable” on its card first"),
    annotate: t("Annotate"),
    annotateTip: t("Mark spots on the image and send it to Claude with your notes"),
    box: t("Box"),
    arrow: t("Arrow"),
    pin: t("Number"),
    toolTip: t("Drag on the image to mark a spot"),
    undo: t("Undo"),
    clearMarks: t("Clear all"),
    send: t("Send to Claude"),
    sendTip: t("Saves an annotated copy and types its path and your notes for Claude (you press Enter)"),
    markNote: t("What should Claude do here?"),
    generalNote: t("Anything else for Claude? (optional)"),
    annotHelp: t("Drag on the image to draw a box, an arrow or a number, then write a note for each one."),
    sentOk: t("Sent. Finish the message in Claude's chat and press Enter."),
    copiedOk: t("Copied: paste it into Claude's chat and press Enter."),
    tooBigToAnnotate: t("This image is too big for the browser to annotate."),
    sendFailed: t("Couldn't send it: see the message from VS Code."),
    loading: t("Loading…"),
    cantAnnotate: t("Can't load this image to annotate it."),
    back: t("Back"),
    remove: t("Remove"),
  };
}
