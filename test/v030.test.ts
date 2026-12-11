import { describe, expect, it } from "vitest";
import { TranscriptParser, kindFromPath, pathsInCommand, relativePathsInCommand } from "../src/parser";

// 0.3.0: audio, PDF, SendUserFile y herramientas nuevas. Líneas sintéticas con la forma de las reales.
const use = (id: string, name: string, input: object, cwd?: string) =>
  JSON.stringify({ type: "assistant", timestamp: "2026-12-11T10:00:00Z", cwd, message: { content: [{ type: "tool_use", id, name, input }] } });
const result = (id: string, content: unknown, extra: object = {}) =>
  JSON.stringify({ type: "user", timestamp: "2026-12-11T10:00:01Z", message: { content: [{ type: "tool_result", tool_use_id: id, content, ...extra }] } });

describe("formatos nuevos", () => {
  it("audio y PDF se reconocen por la extensión", () => {
    for (const f of ["a.mp3", "a.WAV", "a.ogg", "a.oga", "a.opus", "a.m4a", "a.aac", "a.flac"]) expect(kindFromPath(f), f).toBe("audio");
    expect(kindFromPath("informe.pdf")).toBe("pdf");
    expect(kindFromPath("notas.txt")).toBeUndefined();
  });

  it("las rutas de comandos salen de la misma lista (también bmp, que antes se perdía)", () => {
    expect(pathsInCommand("magick in.png /tmp/out.bmp")).toEqual(["/tmp/out.bmp"]);
    expect(pathsInCommand('ffmpeg -i x.wav "/tmp/mi toma.mp3"')).toEqual(["/tmp/mi toma.mp3"]);
    expect(relativePathsInCommand("python tts.py -o voces/intro.flac && open informe.pdf")).toEqual(["voces/intro.flac", "informe.pdf"]);
    // «html» no se queda en «htm» ni «jpeg» en «jpe».
    expect(pathsInCommand("cp a /x/i.html /x/f.jpeg")).toEqual(["/x/i.html", "/x/f.jpeg"]);
  });

  it("Write de un PDF y Read de un audio", () => {
    const p = new TranscriptParser();
    p.parseLine(use("w", "Write", { file_path: "/x/doc.pdf" }));
    p.parseLine(use("r", "Read", { file_path: "/x/voz.mp3" }));
    expect(p.parseLine(result("w", "ok"))[0]).toMatchObject({ kind: "pdf", action: "write" });
    expect(p.parseLine(result("r", "ok"))[0]).toMatchObject({ kind: "audio", action: "read" });
  });
});

describe("SendUserFile", () => {
  it("cada archivo multimedia es un elemento «sent» con su pie de foto, sin filtro de fecha", () => {
    const p = new TranscriptParser();
    p.parseLine(use("s", "SendUserFile", { files: ["/r/a.png", "/r/datos.zip", "/r/informe.pdf"], caption: "Izquierda A, derecha B", status: "normal" }));
    const ev = p.parseLine(result("s", "2 files delivered to user."));
    expect(ev).toHaveLength(2); // el .zip no es multimedia
    expect(ev[0]).toMatchObject({ id: "s~0", kind: "image", path: "/r/a.png", action: "sent", caption: "Izquierda A, derecha B", tool: "SendUserFile" });
    expect(ev[1]).toMatchObject({ id: "s~1", kind: "pdf", path: "/r/informe.pdf" });
    expect(ev.every((e) => !e.guess)).toBe(true);
  });

  it("un solo archivo conserva el id del tool_use; las rutas relativas se resuelven con el cwd", () => {
    const p = new TranscriptParser();
    p.parseLine(use("s1", "SendUserFile", { files: ["out/corte.png"] }, "/proy"));
    expect(p.parseLine(result("s1", "ok"))[0]).toMatchObject({ id: "s1", path: "/proy/out/corte.png" });
  });

  it("si el envío falla (is_error), no sale nada", () => {
    const p = new TranscriptParser();
    p.parseLine(use("s2", "SendUserFile", { files: ["/r/a.png"] }));
    expect(p.parseLine(result("s2", "too big", { is_error: true }))).toEqual([]);
  });

  it("lo que no se pudo entregar (texto real de Claude Code) no sale como «te lo ha mandado»", () => {
    const p = new TranscriptParser();
    p.parseLine(use("s3", "SendUserFile", { files: ["/r/ok.png", "/r/grande clip.mp4"] }));
    const text = "1 file delivered to user.\n  /r/ok.png → file_uuid: x\n1 file could NOT be delivered to the user:\n" +
      "  /r/grande clip.mp4 (38.4 MiB): 38.4 MiB exceeds the 30 MiB upload limit — send a smaller or compressed copy\nTell the user the file was not delivered and why.";
    expect(p.parseLine(result("s3", text)).map((e) => e.path)).toEqual(["/r/ok.png"]);
  });

  it("las líneas api-request-blob (copias de la petición) no duplican eventos", () => {
    const p = new TranscriptParser();
    p.parseLine(use("r9", "Read", { file_path: "/r/a.png" }));
    const blob = JSON.stringify({ type: "api-request-blob", message: { content: [{ type: "tool_result", tool_use_id: "r9", content: "ok" }] } });
    expect(p.parseLine(blob)).toEqual([]);
    expect(p.parseLine(result("r9", "ok"))).toHaveLength(1);
  });
});

describe("herramientas que Visor no conoce", () => {
  it("una ruta multimedia en sus argumentos se propone como «guess» (se comprueba la fecha después)", () => {
    const p = new TranscriptParser();
    p.parseLine(use("n", "RenderScene", { output_path: "/r/escena.webp", files: ["/r/b.wav", "https://x/y.png"] }));
    const ev = p.parseLine(result("n", "done"));
    expect(ev.map((e) => e.path)).toEqual(["/r/escena.webp", "/r/b.wav"]);
    expect(ev.every((e) => e.guess && e.action === "write")).toBe(true);
  });

  it("las herramientas conocidas no pasan por el respaldo", () => {
    const p = new TranscriptParser();
    p.parseLine(use("g", "Grep", { path: "/r/a.png", pattern: "x" }));
    expect(p.parseLine(result("g", "nada"))).toEqual([]);
  });
});
