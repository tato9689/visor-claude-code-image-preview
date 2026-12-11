const vscode = require("vscode");
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const hasCmd = (c) => { try { execSync(`command -v ${c}`, { stdio: "ignore" }); return true; } catch { return false; } };
const shotDir = process.env.CP_SHOTS;
let n = 0;
async function shot(name) {
  if (!shotDir) return;
  await vscode.commands.executeCommand("notifications.clearAll");
  await sleep(900);
  execSync(`import -window root ${path.join(shotDir, `${String(++n).padStart(2, "0")}-${name}.png`)}`);
}
function check(cond, msg) {
  if (!cond) throw new Error("FALLO: " + msg);
  console.log("  ok -", msg);
}

exports.run = async function () {
  const ws = process.env.CP_WORKSPACE;
  const dir = path.join(process.env.CLAUDE_CONFIG_DIR, "projects", ws.replace(/[^a-zA-Z0-9]/g, "-"));
  const session = path.join(dir, "sesion.jsonl");
  const subDir = path.join(dir, "sesion", "subagents");
  const sprite = path.join(ws, "hero sprite.png"); // con espacio a propósito
  const foto = path.join(ws, "photo.jpg");
  const svg = path.join(ws, "logo.svg");
  const html = path.join(ws, "web", "page.html");
  const video = path.join(ws, "clip.mp4");
  fs.mkdirSync(path.join(ws, "web", "img"), { recursive: true });

  // Sprite de 16×16 (pixel art) y una foto grande; generados aquí para no depender de archivos de nadie.
  execSync(`convert -size 16x16 xc:none -fill '#d97757' -draw 'rectangle 4,2 11,13' -fill '#222' -draw 'point 6,5' -draw 'point 9,5' png32:"${sprite}"`);
  execSync(`convert -size 480x320 gradient:'#335'-'#c96' -fill white -pointsize 40 -gravity center -annotate 0 'PHOTO' "${foto}"`);
  fs.writeFileSync(svg, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60"><rect width="100" height="60" fill="#d97757"/><text x="50" y="38" font-size="20" text-anchor="middle" fill="#fff">SVG</text></svg>');
  execSync(`convert -size 120x80 xc:'#2a7' "${path.join(ws, "web", "img", "green.png")}"`);
  fs.writeFileSync(path.join(ws, "web", "style.css"), "h1{color:#c33;font-family:sans-serif}");
  fs.writeFileSync(html, '<link rel="stylesheet" href="style.css"><h1>Hello from an HTML page</h1><p>Relative image:</p><img src="img/green.png"><script>document.body.append("JS!")</script>');

  const line = (o) => JSON.stringify(o) + "\n";
  const ts = () => new Date().toISOString();
  const use = (id, name, input) => line({ type: "assistant", timestamp: ts(), message: { content: [{ type: "tool_use", id, name, input }] } });
  const res = (id, content) => line({ type: "user", timestamp: ts(), message: { content: [{ type: "tool_result", tool_use_id: id, content }] } });
  const b64 = (f) => fs.readFileSync(f).toString("base64");

  // Histórico previo: el sprite leído (con base64) y el HTML escrito.
  fs.writeFileSync(session,
    use("a", "Read", { file_path: sprite }) + res("a", [{ type: "image", source: { type: "base64", media_type: "image/png", data: b64(sprite) } }]) +
    use("b", "Write", { file_path: html }) + res("b", "ok"));

  // Terminal falsa llamada "claude" que apunta lo que le escriben.
  let typed = "";
  const pty = { onDidWrite: new vscode.EventEmitter().event, open() {}, close() {}, handleInput: (d) => (typed += d) };
  vscode.window.createTerminal({ name: "claude", pty });

  const ext = vscode.extensions.all.find((e) => e.packageJSON.name === "visor-for-claude-code");
  if (!ext) throw new Error("extensión no encontrada");
  await ext.activate();
  await vscode.commands.executeCommand("workbench.action.closeAuxiliaryBar");
  await vscode.commands.executeCommand("workbench.view.extension.visor");
  const state = () => vscode.commands.executeCommand("visor._state");
  const t0 = Date.now();
  for (let i = 0; i < 150 && (await state()).items.length < 2; i++) await sleep(100);
  console.log(`  histórico cargado en ${Date.now() - t0} ms`);
  await sleep(500);
  check((await state()).items.length === 2, "carga el histórico (2 elementos)");
  {
    const { language, sample } = await state();
    check(sample === (language.startsWith("es") ? "Hoy" : "Today"), `textos en el idioma de VS Code (${language} → ${sample})`);
  }

  // En vivo: Claude rehace el sprite desde la terminal → segunda versión.
  execSync(`convert -size 16x16 xc:none -fill '#5a8dee' -draw 'rectangle 3,1 12,14' -fill '#fff' -draw 'point 6,5' -draw 'point 9,5' png32:"${sprite}"`);
  fs.appendFileSync(session, use("c", "Bash", { command: `python3 gen.py -o "${sprite}"` }) + res("c", "ok"));
  // …y un SVG, una foto y un vídeo con audio AAC (el normal de un .mp4).
  execSync(`ffmpeg -v error -y -f lavfi -i testsrc=size=320x180:rate=24 -f lavfi -i sine=frequency=440 -t 2 -c:v libx264 -pix_fmt yuv420p -c:a aac "${video}"`);
  fs.appendFileSync(session,
    use("d", "Write", { file_path: svg }) + res("d", "ok") +
    use("e", "Bash", { command: `fal run kling -o ${video}` }) + res("e", "ok"));
  // Un subagente lee la foto.
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "agent-1.jsonl"),
    use("f", "Read", { file_path: foto }) + res("f", [{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64(foto) } }]));
  await sleep(5500);

  const s = await state();
  console.log("  items:", s.items.map((i) => path.basename(i.path || "?")).join(", "));
  check(s.items.length === 6, `llegan los nuevos en vivo (${s.items.length}/6)`);
  check(s.items.some((i) => i.sub && i.path === foto), "sigue al subagente");
  console.log("  caps del panel:", JSON.stringify(s.caps));
  await shot("panel");

  // Pixel art ampliado.
  await vscode.commands.executeCommand("visor._ui", { action: "image", path: sprite });
  await shot("sprite-ampliado");
  // Antes / después.
  await vscode.commands.executeCommand("visor._ui", { action: "compare", path: sprite });
  await shot("antes-despues");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  // Variantes en cuadrícula.
  for (const p of [sprite, foto, svg]) await vscode.commands.executeCommand("visor._ui", { action: "select", path: p });
  await shot("seleccion");
  await vscode.commands.executeCommand("visor._ui", { action: "grid" });
  await shot("cuadricula");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");
  // Filtro.
  await vscode.commands.executeCommand("visor._ui", { action: "kind", value: "video" });
  await shot("filtro-video");
  await vscode.commands.executeCommand("visor._ui", { action: "kind", value: "all" });

  // «Cambiar»: escribe la ruta en la terminal de Claude, sin Enter.
  await vscode.commands.executeCommand("visor.askChange", { path: sprite });
  // La terminal simulada solo recibe texto cuando VS Code la ha abierto; con la máquina cargada tarda más de 500 ms.
  for (let i = 0; i < 100 && typed === ""; i++) await sleep(100);
  check(typed === `'${sprite}' `, `escribe la ruta entre comillas simples en la terminal de Claude: ${JSON.stringify(typed)}`);

  // Una ruta con salto de línea no se escribe nunca (sería como pulsar Enter).
  typed = "";
  await vscode.commands.executeCommand("visor.askChange", { path: "/tmp/x.png\nrm -rf ~" });
  await sleep(300);
  check(typed === "", "no escribe rutas con saltos de línea");

  // Sonido: si VS Code no sabe AAC (versiones viejas), pasa el audio a Opus con ffmpeg.
  await vscode.commands.executeCommand("visor._ui", { action: "soundForce", path: video });
  for (let i = 0; i < 20 && !(await state()).lastSound; i++) await sleep(500);
  const out = (await state()).lastSound;
  check(out && fs.existsSync(out), "prepara el vídeo con sonido");
  const codecs = execSync(`ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "${out}"`).toString().trim().split("\n");
  check(codecs.includes("h264") && codecs.includes("opus"), `vídeo intacto + audio Opus (${codecs.join(", ")})`);

  // HTML con imagen y CSS relativos.
  await vscode.commands.executeCommand("visor._ui", { action: "html", path: html });
  const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
  for (let i = 0; i < 30 && !labels().includes(path.basename(html)); i++) await sleep(200); // la pestaña tarda a veces más de 1,5 s
  const tabs = labels();
  check(tabs.includes(path.basename(html)), `abre el HTML en una pestaña (${tabs.join(", ")})`);
  await shot("html");

  // 0.3.0: Claude te manda (SendUserFile) dos tomas de voz y un PDF; el .m4a (AAC) hay que convertirlo para que suene.
  const wav = path.join(ws, "toma A.wav");
  const m4a = path.join(ws, "toma-b.m4a");
  const pdf = path.join(ws, "informe.pdf");
  execSync(`ffmpeg -v error -y -f lavfi -i sine=frequency=330:duration=3 "${wav}"`);
  execSync(`ffmpeg -v error -y -f lavfi -i sine=frequency=550:duration=3 -c:a aac "${m4a}"`);
  fs.writeFileSync(pdf, "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj 2 0 obj<</Type/Pages/Kids[]/Count 0>>endobj\ntrailer<</Root 1 0 R>>\n%%EOF\n");
  fs.appendFileSync(session, use("g", "SendUserFile", { files: [wav, m4a, pdf], caption: "Two takes and the report", display: "render" }) + res("g", "3 files delivered to user."));
  for (let i = 0; i < 40 && (await state()).items.length < 9; i++) await sleep(250);
  {
    const st = await state();
    check(st.items.length === 9, `llegan las tomas y el PDF de SendUserFile (${st.items.length}/9)`);
    check(["audio", "audio", "pdf"].every((k, i) => st.items[6 + i].kind === k), "audio, audio y PDF, en ese orden");
  }
  await vscode.commands.executeCommand("visor._ui", { action: "kind", value: "audio" });
  await sleep(1500); // forma de onda
  await shot("filtro-audio");
  await vscode.commands.executeCommand("visor._ui", { action: "kind", value: "all" });
  await vscode.commands.executeCommand("visor._ui", { action: "soundForce", path: m4a });
  for (let i = 0; i < 20 && !/\.(mp3|flac)$/.test(String((await state()).lastSound)); i++) await sleep(500);
  const copy = (await state()).lastSound;
  check(/\.(mp3|flac)$/.test(String(copy)) && fs.existsSync(copy), "convierte el .m4a a una copia reproducible");
  const acodec = execSync(`ffprobe -v error -show_entries stream=codec_name -of csv=p=0 "${copy}"`).toString().trim();
  check(acodec === "mp3" || acodec === "flac", `la copia es MP3 o FLAC (${acodec})`);
  // Tomas A/B: se eligen las dos y se comparan.
  await vscode.commands.executeCommand("workbench.view.extension.visor");
  await sleep(1500);
  await vscode.commands.executeCommand("visor._ui", { action: "mediaState", path: m4a });
  await sleep(500);
  {
    const m = (await state()).mediaState || {};
    check(!m.err && m.dur > 2, `el .m4a convertido suena en el panel (${JSON.stringify(m)})`);
  }
  await vscode.commands.executeCommand("visor._ui", { action: "selclear" });
  for (const p of [wav, m4a]) await vscode.commands.executeCommand("visor._ui", { action: "select", path: p });
  await vscode.commands.executeCommand("visor._ui", { action: "grid" });
  for (let i = 0; i < 20 && !labels().includes("Compare variants") && !labels().includes("Comparar variantes"); i++) await sleep(200);
  check(labels().some((l) => /variant/i.test(l)), "abre la comparación de tomas");
  await sleep(2500); // que carguen los audios
  await shot("tomas-ab");
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");


  // ---------- 0.4.0: de la persona a Claude ----------
  const ui = (m) => vscode.commands.executeCommand("visor._ui", m);
  const outbox = path.join(ws, ".visor");
  const inOutbox = () => (fs.existsSync(outbox) ? fs.readdirSync(outbox).filter((f) => f !== ".gitignore") : []);
  const waitTyped = async (re) => { for (let i = 0; i < 200 && !re.test(typed); i++) await sleep(100); return re.test(typed); };
  await vscode.commands.executeCommand("workbench.view.extension.visor");
  await sleep(800);
  const small = (color) => execSync(`convert -size 40x30 xc:'${color}' png:-`).toString("base64");

  // Arrastrar una captura al panel: se guarda en .visor/ (con su .gitignore) y la ruta va a Claude.
  typed = "";
  await ui({ action: "drop", name: "Captura de pantalla 2026.png", mime: "image/png", data: small("#3a6") });
  check(await waitTyped(/\.visor\/Captura-de-pantalla-2026-\d{8}-\d{6}\.png $/), `arrastrar: escribe la ruta guardada (${JSON.stringify(typed)})`);
  check(fs.readFileSync(path.join(outbox, ".gitignore"), "utf8").includes("*"), ".visor lleva su .gitignore");
  check(fs.existsSync(typed.trim()), "la captura está en el disco del servidor");
  for (let i = 0; i < 20 && !(await state()).items.some((it) => it.action === "pasted"); i++) await sleep(100);
  check((await state()).items.some((it) => it.action === "pasted" && it.path === typed.trim()), "sale en el panel como «pegada por ti»");

  // Ctrl+V con una imagen: el portapapeles la llama «image.png» → «screenshot-…».
  typed = "";
  await ui({ action: "pasteEvent", name: "image.png", mime: "image/png", data: small("#a36") });
  check(await waitTyped(/\.visor\/screenshot-\d{8}-\d{6}\.png $/), `pegar: «screenshot-<hora>.png» (${JSON.stringify(typed)})`);

  // Ctrl+V DE VERDAD: imagen en el portapapeles del escritorio (xclip), foco en el panel y la tecla con xdotool.
  if (hasCmd("xclip") && hasCmd("xdotool")) {
    const clipFile = path.join(ws, "..", "clip.png");
    execSync(`convert -size 64x48 xc:'#e90' "${clipFile}"`);
    const clip = require("child_process").spawn("xclip", ["-quiet", "-selection", "clipboard", "-t", "image/png", "-i", clipFile], { stdio: "ignore" });
    try {
      await sleep(500);
      typed = "";
      await vscode.commands.executeCommand("visor.panel.focus");
      await sleep(700);
      execSync("xdotool key --clearmodifiers ctrl+v");
      check(await waitTyped(/\.visor\/screenshot-\d{8}-\d{6}(-\d+)?\.png $/), `Ctrl+V real desde el portapapeles del sistema (${JSON.stringify(typed)})`);
      check(execSync(`identify -format %wx%h "${typed.trim()}"`).toString() === "64x48", "la imagen pegada es la del portapapeles");
    } finally {
      clip.kill();
    }
  } else console.log("  (sin xclip/xdotool: no se prueba el Ctrl+V real)");

  // Varias imágenes a la vez (una de ellas BMP, que Claude no lee: va como PNG): una sola frase con todas las rutas.
  typed = "";
  const bmp = execSync(`convert -size 20x10 xc:'#09f' bmp:-`).toString("base64");
  await ui({ action: "drop", files: [{ name: "uno.png", mime: "image/png", data: small("#111") }, { name: "dos.bmp", mime: "image/bmp", data: bmp }] });
  check(await waitTyped(/uno-\d{8}-\d{6}\.png \S+dos-\d{8}-\d{6}\.png $/), `varias a la vez, en una frase y el BMP como PNG (${JSON.stringify(typed)})`);

  // Un archivo que no es imagen (aunque diga que lo es) no se guarda.
  const before = inOutbox().length;
  typed = "";
  await ui({ action: "drop", name: "evil.png", mime: "image/png", data: Buffer.from("#!/bin/sh\necho hi\n").toString("base64") });
  await ui({ action: "drop", name: "notes.txt", mime: "text/plain", data: Buffer.from("hola").toString("base64") });
  await sleep(1200);
  check(inOutbox().length === before && typed === "", "rechaza lo que no es una imagen de verdad");
  await vscode.commands.executeCommand("notifications.clearAll");
  await shot("capturas-pegadas");

  // Imagen pegada en el chat de Claude ([Image #1]): sale en el panel y se puede guardar como archivo.
  fs.appendFileSync(session, line({ type: "user", uuid: "paste-1", timestamp: ts(), imagePasteIds: [1],
    message: { role: "user", content: [{ type: "text", text: "[Image #1] fix this" }, { type: "image", source: { type: "base64", media_type: "image/png", data: small("#36a") } }] } }));
  for (let i = 0; i < 40 && !(await state()).items.some((it) => it.id === "paste:paste-1#0"); i++) await sleep(100);
  check((await state()).items.some((it) => it.id === "paste:paste-1#0" && !it.path), "la imagen pegada en el chat sale en el panel");
  await shot("imagen-del-chat");
  await ui({ action: "savePasted" });
  for (let i = 0; i < 40 && !inOutbox().some((f) => /^image-1-/.test(f)); i++) await sleep(100);
  check(inOutbox().some((f) => /^image-1-\d{8}-\d{6}\.png$/.test(f)), "«Guardar como archivo» la deja en .visor/image-1-….png");
  check(!!(await state()).items.find((it) => it.id === "paste:paste-1#0").path, "la tarjeta pasa a tener ruta");

  // Anotar la foto (480×320) y mandarla con notas.
  await ui({ action: "annotate", path: foto });
  for (let i = 0; i < 30 && !labels().some((l) => /^(Annotate|Anotar) · /.test(l)); i++) await sleep(200);
  check(labels().some((l) => /^(Annotate|Anotar) · photo\.jpg$/.test(l)), "abre el editor de anotaciones");
  // Lo que se manda a una pestaña antes de que cargue su código se pierde: se espera a su aviso.
  for (let i = 0; i < 100 && !(await state()).annotReady; i++) await sleep(100);
  check((await state()).annotReady, "el editor de anotaciones ha cargado la imagen");
  typed = "";
  await ui({ target: "viewer", marks: [{ kind: "box", at: [20, 20, 200, 120], note: "make it bigger" }, { kind: "arrow", at: [400, 300, 300, 200] }, { kind: "pin", at: [300, 200], note: "here" }], note: "and a bit darker" });
  check(await waitTyped(/notes-/), "manda la copia anotada");
  console.log("  texto para Claude:", typed);
  check(/\.visor\/photo-notes-\d{8}-\d{6}\.png .+ \(480×320 px\)\. 1 \(\w+ 20,20–200,120\): make it bigger; 2 \(\w+ 400,300 → 300,200\); 3 \(\w+ 300,200\): here\. and a bit darker $/.test(typed), "con cada marca, su posición y su nota");
  const annotated = typed.split(" ")[0];
  check(execSync(`identify -format %wx%h "${annotated}"`).toString() === "480x320", "la copia anotada tiene el tamaño de la original");
  const red = execSync(`convert "${annotated}" -format "%[pixel:p{110,20}]" info:`).toString();
  check(/srgba?\((2[0-9]{2}|1[89][0-9]),\s*[0-9]{1,2},/.test(red), `la marca está dibujada en la imagen (${red})`);
  await shot("anotada");
  if (shotDir) fs.copyFileSync(annotated, path.join(shotDir, "copia-anotada.png"));
  await vscode.commands.executeCommand("workbench.action.closeActiveEditor");


  // La terminal de Claude no siempre se llama «claude» (el CLI pone de título un resumen de la tarea):
  // se reconoce por el proceso «claude» que tiene dentro, aunque otra terminal esté activa.
  for (const term of vscode.window.terminals) term.dispose();
  await sleep(500);
  const sink = path.join(ws, "..", "claude-typed.txt");
  const real = vscode.window.createTerminal({ name: "✳ Fix the login bug", shellPath: "/bin/bash", shellArgs: ["--norc", "--noprofile"] });
  real.sendText(`stty raw -echo; exec -a claude cat > "${sink}"`);
  for (let i = 0; i < 50 && !fs.existsSync(sink); i++) await sleep(100);
  await sleep(500);
  const other = vscode.window.createTerminal({ name: "bash", shellPath: "/bin/bash", shellArgs: ["--norc", "--noprofile"] });
  other.show();
  await sleep(800);
  await vscode.commands.executeCommand("visor.askChange", { path: foto });
  for (let i = 0; i < 50 && !fs.readFileSync(sink, "utf8").includes("photo.jpg"); i++) await sleep(100);
  check(fs.readFileSync(sink, "utf8") === foto + " ", `escribe en la terminal que tiene Claude dentro aunque se llame «${real.name}» (${JSON.stringify(fs.readFileSync(sink, "utf8"))})`);
  real.dispose();
  await sleep(500);
  // Sin Claude a la vista, en una terminal cualquiera no se escribe nada que un shell pueda ejecutar: va al portapapeles.
  const raro = path.join(ws, "a$(id).png");
  fs.copyFileSync(foto, raro);
  await vscode.env.clipboard.writeText("");
  other.show();
  await sleep(500);
  await vscode.commands.executeCommand("visor.askChange", { path: raro });
  for (let i = 0; i < 30 && !(await vscode.env.clipboard.readText()); i++) await sleep(100);
  check((await vscode.env.clipboard.readText()) === `'${raro}' `, "una ruta con $(…) va al portapapeles, no a una terminal que podría ser un shell");
  other.dispose();

  const cmds = await vscode.commands.getCommands(true);
  for (const c of ["visor.clear", "visor.togglePause", "visor.askChange", "visor.suggest"]) check(cmds.includes(c), "comando " + c);
  console.log("E2E OK");
};
