// Panel lateral: lista de lo que Claude ha leído o generado, lo más nuevo arriba.
(function () {
  const vscode = acquireVsCodeApi();
  const $ = (id) => document.getElementById(id);
  const T = JSON.parse(document.body.dataset.i18n); // textos ya traducidos por la extensión
  const list = $("list");
  const status = $("status");
  const notice = $("notice");
  const seen = new Set();
  const byPath = new Map(); // ruta → tarjeta: si el mismo archivo vuelve a aparecer, sube arriba en vez de duplicarse
  const selected = new Map(); // ruta → item, para comparar variantes
  const filter = { kind: "all", text: "", today: false };

  const ICON = { image: "file-media", svg: "symbol-color", html: "globe", video: "device-camera-video", audio: "music", pdf: "file-pdf" };
  // Filtros de la barra: el SVG cuenta como imagen; HTML y PDF van juntos en «Docs».
  const FILTER_KIND = { svg: "image", html: "doc", pdf: "doc" };
  const WAVE_MAX_BYTES = 25 * 1024 * 1024; // más grande, la forma de onda tardaría demasiado en calcularse
  const PIXEL_MAX = 256; // imágenes de este tamaño o menos se tratan como pixel art

  // ¿Este VS Code sabe reproducir el audio de un .mp4 normal (AAC)? Hoy no, pero si algún día sí, no hace falta ffmpeg.
  const probe = document.createElement("video");
  const canAac = !!probe.canPlayType('audio/mp4; codecs="mp4a.40.2"');
  vscode.postMessage({
    type: "caps",
    caps: {
      aac: probe.canPlayType('audio/mp4; codecs="mp4a.40.2"'), opus: probe.canPlayType('video/mp4; codecs="avc1.42E01E, opus"'),
      oggOpus: probe.canPlayType('audio/ogg; codecs="opus"'), mp3: probe.canPlayType("audio/mpeg"), flac: probe.canPlayType("audio/flac"), wav: probe.canPlayType("audio/wav"),
    },
  });

  // ---------- utilidades ----------

  function el(tag, cls, text) {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  }

  function icon(name) {
    return el("i", "codicon codicon-" + name);
  }

  /** Botón con icono y, opcionalmente, texto. Sin texto, el título hace de etiqueta. */
  function button(iconName, label, title, onClick, cls) {
    const b = el("button", cls || "");
    if (iconName) b.append(icon(iconName));
    if (label) b.append(document.createTextNode(" " + label));
    b.title = title || label || "";
    if (!label) b.setAttribute("aria-label", b.title);
    b.onclick = (ev) => {
      ev.stopPropagation();
      onClick(ev);
    };
    return b;
  }

  function time(ts) {
    if (!ts) return "";
    const d = new Date(ts);
    return isNaN(d) ? "" : d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  }

  function isToday(ts) {
    if (!ts) return false;
    const d = new Date(ts);
    return !isNaN(d) && d.toDateString() === new Date().toDateString();
  }

  const isPicture = (item) => item.kind === "image" || item.kind === "svg";
  // Lo que se puede elegir para comparar: imágenes (variantes) y audio (tomas A/B).
  const isSelectable = (item) => (isPicture(item) || item.kind === "audio") && item.src && item.path;

  function duration(sec) {
    if (!isFinite(sec)) return "";
    const s = Math.round(sec);
    return Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  }

  const WAVE_MAX_SECONDS = 10 * 60; // una locución, un efecto o una canción; un podcast de una hora, no
  let waveQueue = Promise.resolve(); // de una en una: al abrir una sesión con 60 audios no se decodifican todos a la vez

  /** Forma de onda del audio en un canvas; clic para saltar. Si el formato no se puede decodificar, no se pinta y ya. */
  function waveform(item, canvas, audio) {
    if (item.size && item.size > WAVE_MAX_BYTES) return canvas.remove();
    let peaks = null;
    const draw = () => {
      if (!peaks || !canvas.clientWidth) return; // oculta por un filtro: se pinta al volver a verse (ResizeObserver)
      const w = (canvas.width = canvas.clientWidth * devicePixelRatio);
      const h = (canvas.height = canvas.clientHeight * devicePixelRatio);
      const g = canvas.getContext("2d");
      const css = getComputedStyle(canvas);
      const played = audio.duration ? audio.currentTime / audio.duration : 0;
      g.clearRect(0, 0, w, h);
      const bar = w / peaks.length;
      peaks.forEach((p, i) => {
        g.fillStyle = i / peaks.length < played ? css.color : css.borderTopColor;
        const bh = Math.max(1, p * h);
        g.fillRect(i * bar, (h - bh) / 2, Math.max(1, bar - 1), bh);
      });
    };
    // Hace falta saber cuánto dura antes de decodificar nada.
    const metadata = new Promise((resolve, reject) => {
      if (audio.readyState >= 1) return resolve();
      audio.addEventListener("loadedmetadata", () => resolve(), { once: true });
      audio.addEventListener("error", () => reject(new Error("can't read the audio")), { once: true });
      // Una tarjeta quitada (reset) puede no cargar nunca: sin este tope, la cola se quedaría parada para siempre.
      setTimeout(() => reject(new Error("no metadata after 15 s")), 15000);
    });
    const job = () =>
      metadata
        .then(() => {
          if (!(audio.duration <= WAVE_MAX_SECONDS)) throw new Error("longer than " + WAVE_MAX_SECONDS / 60 + " min");
          return fetch(audio.currentSrc || item.src);
        })
        .then((r) => {
          if (!r.ok) throw new Error("HTTP " + r.status);
          return r.arrayBuffer();
        })
        .then((buf) => {
          if (buf.byteLength > WAVE_MAX_BYTES) throw new Error("too big for a waveform");
          // A 8 kHz: para 120 barras sobra, y ocupa 5 veces menos memoria que a 44,1 kHz.
          return new OfflineAudioContext(1, 1, 8000).decodeAudioData(buf);
        })
        .then((ab) => {
          const data = ab.getChannelData(0);
          const n = 120;
          const step = Math.floor(data.length / n) || 1;
          peaks = [];
          for (let i = 0; i < n; i++) {
            let m = 0;
            for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += 4) m = Math.max(m, Math.abs(data[j]));
            peaks.push(m);
          }
          const top = Math.max(...peaks) || 1;
          peaks = peaks.map((p) => p / top);
          canvas.hidden = false;
          draw();
        })
        .catch((err) => {
          // Sin forma de onda no pasa nada grave (el reproductor sigue ahí); se apunta en la consola de herramientas del webview.
          console.warn("Visor: no waveform for " + item.name + ": " + (err && err.message));
          canvas.remove();
        });
    waveQueue = waveQueue.then(job);
    if (window.ResizeObserver) new ResizeObserver(draw).observe(canvas);
    audio.addEventListener("timeupdate", draw);
    canvas.onclick = (ev) => {
      if (!audio.duration) return;
      const r = canvas.getBoundingClientRect();
      audio.currentTime = ((ev.clientX - r.left) / r.width) * audio.duration;
      draw();
    };
  }

  /** Pixel art: nítido y ampliado a un múltiplo entero, que es como se ve bien. */
  function fitPixel(img, maxW, maxH) {
    const w = img.naturalWidth;
    const h = img.naturalHeight;
    if (!w || !h || w > PIXEL_MAX || h > PIXEL_MAX) return false;
    const scale = Math.max(1, Math.floor(Math.min(maxW / w, maxH / h)));
    img.classList.add("pixel");
    img.style.width = w * scale + "px";
    img.style.height = h * scale + "px";
    return true;
  }

  // ---------- tarjetas ----------

  function card(item) {
    const c = el("div", "card");
    c.dataset.kind = FILTER_KIND[item.kind] || item.kind;
    c.dataset.name = (item.name || "").toLowerCase();
    c.dataset.ts = item.timestamp || "";
    if (item.path) {
      // Menú de clic derecho (lo pinta VS Code; ver "webview/context" en package.json).
      c.dataset.vscodeContext = JSON.stringify({ cpHasPath: true, path: item.path, preventDefaultContextMenuItems: true });
    }

    const head = el("div", "head");
    if (isSelectable(item)) {
      const sel = button(selected.has(item.path) ? "pass-filled" : "circle-large-outline", "", T.selectToCompare, () => toggleSelect(item, sel), "sel");
      head.append(sel);
    } else {
      head.append(icon(ICON[item.kind] || "file"));
    }
    const name = el("span", "name", item.name);
    name.title = item.path || "";
    head.append(name);
    if (item.sub) head.append(el("span", "badge", T.subagent));
    if (item.versions) head.append(el("span", "badge", "v" + item.versions.length));
    const verb = item.action === "sent" ? T.sent : item.action === "pasted" ? T.pasted : item.action === "write" ? T.written : T.read;
    const meta = el("span", "meta", verb + " · " + time(item.timestamp));
    head.append(meta);
    c.append(head);
    if (item.caption) c.append(el("div", "caption", item.caption));

    if (item.src && isPicture(item)) {
      const img = el("img", "thumb");
      img.src = item.src;
      img.alt = item.name;
      img.onload = () => fitPixel(img, list.clientWidth - 16, 260);
      img.onerror = () => img.replaceWith(el("div", "missing", T.cantShow)); // formato que el webview no sabe pintar, o archivo dañado
      img.onclick = () => openImage(item);
      c.append(img);
    } else if (item.src && item.kind === "video") {
      const v = el("video", "thumb");
      v.src = item.src;
      v.controls = true;
      v.muted = true;
      v.preload = "metadata";
      v.onerror = () => {
        if (c.soundReady) return; // el error es de la versión con sonido: lo gestiona withSound
        v.replaceWith(el("div", "missing", T.cantShow));
        c.media = undefined;
        soundButton(c)?.remove();
      };
      c.append(v);
      c.media = v;
    } else if (item.src && item.kind === "audio") {
      const box = el("div", "audio");
      const wave = el("canvas", "wave");
      wave.hidden = true;
      const a = el("audio");
      a.src = item.src;
      a.controls = true;
      a.preload = "metadata";
      a.onloadedmetadata = () => {
        if (!c.durationShown && isFinite(a.duration)) meta.textContent += " · " + duration(a.duration);
        c.durationShown = c.durationShown || isFinite(a.duration);
      };
      // Formato que este VS Code no sabe reproducir (.m4a/AAC): se ofrece convertir una copia con ffmpeg.
      a.onerror = () => {
        if (c.soundReady || c.convertOffered || !c.actions) return;
        c.convertOffered = true;
        const b = button("unmute", T.convert, T.convertTip, () => withSound(item, c, b), "primary");
        c.actions.prepend(b);
      };
      box.append(wave, a);
      c.append(box);
      c.media = a;
      waveform(item, wave, a);
    } else if (item.kind === "pdf" && !item.missing) {
      c.append(button("file-pdf", T.openPdf, "", () => vscode.postMessage({ type: "openPdf", path: item.path }), "wide"));
    } else if (item.kind === "html") {
      c.append(button("globe", T.viewHtml, "", () => vscode.postMessage({ type: "openHtml", path: item.path }), "wide"));
    } else if (item.missing) {
      c.append(el("div", "missing", item.missingText || T.fileGone));
    }

    if (item.canSave) {
      // Imagen pegada en el chat de Claude: solo existe en el historial. Se guarda como archivo y la tarjeta pasa a ser normal.
      const actions = el("div", "actions");
      actions.append(button("save", T.saveFile, T.saveFileTip, () => vscode.postMessage({ type: "savePasted", id: item.id }), "primary"));
      if (item.src) actions.append(button("pencil", T.annotate, T.annotateTip, () => openAnnotate(item)));
      c.append(actions);
    }

    if (item.path) {
      const actions = el("div", "actions");
      const post = (type) => () => vscode.postMessage({ type, path: item.path });
      actions.append(button("edit", T.change, T.changeTip, post("ask"), "primary"));
      if (isPicture(item) && item.src) actions.append(button("pencil", T.annotate, T.annotateTip, () => openAnnotate(item)));
      if (item.versions) actions.append(button("diff", T.beforeAfter, T.beforeAfterTip, () => openCompare(item)));
      if (item.kind === "video" && item.src) {
        const snd = button("unmute", T.sound, T.soundTip, () => withSound(item, c, snd));
        actions.append(snd);
      }
      const tools = el("span", "tools");
      c.actions = actions;
      tools.append(
        button("go-to-file", "", T.open, post("open")),
        button("copy", "", T.copyPath, post("copyPath")),
        button("folder-opened", "", T.reveal, post("reveal")),
      );
      actions.append(tools);
      c.append(actions);
    }
    return c;
  }

  function add(item, atTop) {
    if (seen.has(item.id)) return;
    seen.add(item.id);
    const old = item.path && byPath.get(item.path);
    if (old) {
      if (!atTop) return; // al cargar el histórico (de nuevo a viejo) gana la primera, la más reciente
      old.remove();
    }
    const c = card(item);
    c.item = item;
    if (item.path) {
      byPath.set(item.path, c);
      if (selected.has(item.path)) selected.set(item.path, item);
    }
    if (atTop) list.prepend(c);
    else list.append(c);
    applyFilter(c);
    updateStatus();
  }

  function reset() {
    list.replaceChildren();
    seen.clear();
    byPath.clear();
    selected.clear();
    updateSelbar();
  }

  // ---------- filtros ----------

  function matches(c) {
    if (filter.kind !== "all" && c.dataset.kind !== filter.kind) return false;
    if (filter.text && !c.dataset.name.includes(filter.text)) return false;
    if (filter.today && !isToday(c.dataset.ts)) return false;
    return true;
  }

  function applyFilter(c) {
    c.hidden = !matches(c);
  }

  function applyAll() {
    for (const c of list.children) applyFilter(c);
    updateStatus();
  }

  function updateStatus() {
    if (!list.children.length) return;
    const visible = [...list.children].filter((c) => !c.hidden).length;
    status.textContent = visible ? "" : T.noMatch;
  }

  for (const b of $("kinds").children) {
    b.onclick = () => {
      filter.kind = b.dataset.kind;
      for (const o of $("kinds").children) o.classList.toggle("on", o === b);
      applyAll();
    };
  }
  $("search").oninput = (e) => {
    filter.text = e.target.value.trim().toLowerCase();
    applyAll();
  };
  $("today").onclick = () => {
    filter.today = !filter.today;
    $("today").classList.toggle("on", filter.today);
    applyAll();
  };

  // ---------- selección para comparar variantes ----------

  function toggleSelect(item, btn) {
    if (selected.has(item.path)) selected.delete(item.path);
    else selected.set(item.path, item);
    btn.replaceChildren(icon(selected.has(item.path) ? "pass-filled" : "circle-large-outline"));
    btn.closest(".card").classList.toggle("selected", selected.has(item.path));
    updateSelbar();
  }

  function updateSelbar() {
    const n = selected.size;
    $("selbar").hidden = n === 0;
    $("selcount").textContent = n === 1 ? T.oneSelected : T.nSelected.replace("{0}", n);
    $("compare").disabled = n < 2;
  }

  $("compare").onclick = () => openGrid([...selected.values()]);
  $("selclear").onclick = () => {
    selected.clear();
    for (const c of list.querySelectorAll(".card.selected")) {
      c.classList.remove("selected");
      const b = c.querySelector(".sel");
      if (b) b.replaceChildren(icon("circle-large-outline"));
    }
    updateSelbar();
  };

  // ---------- visor (pestaña aparte, más grande) ----------

  const openImage = (item) => vscode.postMessage({ type: "view", mode: "image", item });
  const openCompare = (item) => vscode.postMessage({ type: "view", mode: "compare", item });
  const openGrid = (items) => vscode.postMessage({ type: "view", mode: "grid", items });
  const openAnnotate = (item) => vscode.postMessage({ type: "view", mode: "annotate", item });

  // ---------- capturas hacia Claude: Ctrl+V o arrastrar al panel ----------

  const IMAGE_TYPES = /^image\/(png|jpeg|gif|webp|bmp)$/;

  /** Un archivo como data: URL. Un BMP se pasa a PNG: Claude no lee BMP. */
  async function readImage(f) {
    if (f.type === "image/bmp") {
      const bmp = await createImageBitmap(f);
      const c = document.createElement("canvas");
      c.width = bmp.width;
      c.height = bmp.height;
      c.getContext("2d").drawImage(bmp, 0, 0);
      return { name: (f.name || "image").replace(/\.bmp$/i, "") + ".png", data: c.toDataURL("image/png") };
    }
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve({ name: f.name || "", data: r.result });
      r.onerror = () => reject(r.error || new Error("FileReader"));
      r.readAsDataURL(f);
    });
  }

  /**
   * Las imágenes van a la extensión en un solo mensaje: las guarda en el servidor (también por Remote-SSH) y escribe
   * sus rutas para Claude de una vez. Devuelve cuántas se han podido leer.
   */
  async function upload(files) {
    const ok = files.filter((f) => IMAGE_TYPES.test(f.type));
    const bad = files.filter((f) => !IMAGE_TYPES.test(f.type));
    if (bad.length) vscode.postMessage({ type: "uploadRejected", names: bad.map((f) => f.name || f.type || "?").join(", ") });
    const read = [];
    const failed = [];
    for (const f of ok) {
      try {
        read.push(await readImage(f));
      } catch (err) {
        console.warn("Visor: can't read " + f.name, err);
        failed.push(f.name || f.type);
      }
    }
    if (failed.length) vscode.postMessage({ type: "uploadFailed", names: failed.join(", ") });
    if (read.length) {
      status.textContent = "";
      vscode.postMessage({ type: "upload", files: read });
    }
    return read.length;
  }

  document.addEventListener("paste", (ev) => {
    const files = [...((ev.clipboardData && ev.clipboardData.files) || [])];
    // Texto pegado en el buscador: lo normal.
    if (!files.length) return;
    ev.preventDefault();
    upload(files);
  });

  const hasFiles = (ev) => ev.dataTransfer && [...ev.dataTransfer.types].includes("Files");
  let dragDepth = 0;
  document.addEventListener("dragenter", (ev) => {
    if (!hasFiles(ev)) return;
    dragDepth++;
    document.body.classList.add("dropping");
  });
  document.addEventListener("dragleave", () => {
    if (--dragDepth <= 0) {
      dragDepth = 0;
      document.body.classList.remove("dropping");
    }
  });
  document.addEventListener("dragover", (ev) => {
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    ev.dataTransfer.dropEffect = "copy";
  });
  document.addEventListener("drop", (ev) => {
    dragDepth = 0;
    document.body.classList.remove("dropping");
    if (!hasFiles(ev)) return;
    ev.preventDefault();
    upload([...ev.dataTransfer.files]);
  });

  /** Botón de la barra: lee el portapapeles si el webview lo permite; si no, explica Ctrl+V. */
  $("pasteBtn").onclick = async () => {
    try {
      const files = [];
      for (const it of await navigator.clipboard.read()) {
        const type = it.types.find((x) => IMAGE_TYPES.test(x));
        if (type) files.push(new File([await it.getType(type)], "image." + type.split("/")[1], { type }));
      }
      if (!files.length) status.textContent = T.noImageInClipboard;
      else await upload(files);
    } catch (err) {
      // El webview no siempre deja leer el portapapeles: Ctrl+V sobre el panel funciona siempre.
      console.warn("Visor: clipboard.read failed", err);
      status.textContent = T.pasteHint;
    }
  };

  // ---------- vídeo con sonido ----------

  function withSound(item, c, btn) {
    const v = c.media;
    if (!v) return;
    if ((canAac && item.kind === "video") || c.soundReady) {
      v.muted = false;
      play(v);
      return;
    }
    btn.disabled = true;
    btn.replaceChildren(icon("loading"), document.createTextNode(" " + T.preparing));
    btn.querySelector(".codicon").classList.add("codicon-modifier-spin");
    vscode.postMessage({ type: "withSound", id: item.id, path: item.path });
  }

  function cardById(id) {
    for (const c of list.children) if (c.item && c.item.id === id) return c;
    return undefined;
  }

  function soundButton(c) {
    return [...c.querySelectorAll("button")].find((b) => b.querySelector(".codicon-unmute, .codicon-loading, .codicon-mute"));
  }

  /** play() devuelve una promesa: si el archivo no se puede reproducir, de eso ya avisa onerror. */
  function play(media) {
    const p = media.play();
    if (p && p.catch) p.catch(() => {});
  }

  /** Error de sonido visible en la tarjeta (no solo en el título del botón), con el botón listo para reintentar. */
  function soundError(c, text) {
    let note = c.querySelector(".sounderr");
    if (!note) {
      note = el("div", "missing sounderr");
      (c.actions || c).before(note);
    }
    note.textContent = text;
    const b = soundButton(c);
    if (!b) return;
    b.disabled = false;
    if (c.item.kind === "audio") b.replaceChildren(icon("unmute"), document.createTextNode(" " + T.convert));
    else b.replaceChildren(icon("mute"), document.createTextNode(" " + T.noSound));
    b.title = text;
  }

  // ---------- mensajes de la extensión ----------

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    if (m.type === "reset") {
      reset();
      for (const it of m.items.slice().reverse()) add(it, false);
      status.textContent = m.items.length ? "" : T.waiting;
    } else if (m.type === "add") {
      add(m.item, true);
    } else if (m.type === "replace") {
      // La imagen pegada en el chat ya es un archivo: su tarjeta se rehace con todas las acciones.
      const c = cardById(m.id);
      if (!c) return;
      const fresh = card(m.item);
      fresh.item = m.item;
      if (m.item.path) byPath.set(m.item.path, fresh);
      c.replaceWith(fresh);
      applyFilter(fresh);
    } else if (m.type === "clear") {
      reset();
      status.textContent = T.cleared;
    } else if (m.type === "paused") {
      status.textContent = m.value ? T.paused : "";
    } else if (m.type === "status") {
      status.textContent = m.text;
    } else if (m.type === "notice") {
      notice.textContent = m.text;
      notice.hidden = !m.text;
    } else if (m.type === "videoSrc") {
      const c = cardById(m.id);
      if (!c || !c.media) return;
      c.soundReady = true;
      const t = c.media.currentTime;
      // Si ni la copia suena, que se vea en la tarjeta en vez de quedarse un reproductor muerto.
      c.media.onerror = () => {
        c.soundReady = false;
        soundError(c, T.soundFailed);
      };
      c.media.src = m.src;
      c.media.currentTime = t;
      c.media.muted = false;
      play(c.media);
      const err = c.querySelector(".sounderr");
      if (err) err.remove();
      // La copia reproducible es la que se usa también al comparar tomas.
      c.item.src = m.src;
      // El original no se pudo decodificar y se quedó sin forma de onda: con la copia, sí.
      if (c.item.kind === "audio" && !c.querySelector("canvas.wave")) {
        const wave = el("canvas", "wave");
        wave.hidden = true;
        c.media.before(wave);
        waveform(c.item, wave, c.media);
      }
      const b = soundButton(c);
      if (b && c.item.kind === "audio") b.remove(); // ya suena: el botón de convertir sobra
      else if (b) {
        b.disabled = false;
        b.replaceChildren(icon("unmute"), document.createTextNode(" " + T.withSound));
      }
    } else if (m.type === "debug") {
      // Solo lo usa la prueba automática para abrir el visor sin hacer clic.
      const c = byPath.get(m.path);
      if (m.action === "image" && c) openImage(c.item);
      if (m.action === "compare" && c && c.item.versions) openCompare(c.item);
      if (m.action === "select" && c) c.querySelector(".sel").click();
      if (m.action === "grid") $("compare").click();
      if (m.action === "selclear") $("selclear").click();
      if (m.action === "mediaState" && c && c.media) {
        const md = c.media;
        vscode.postMessage({ type: "mediaState", state: { src: md.currentSrc.split("/").pop(), err: md.error && md.error.code, ready: md.readyState, dur: md.duration } });
      }
      if (m.action === "sound" && c) soundButton(c).click();
      if (m.action === "soundForce" && c) vscode.postMessage({ type: "withSound", id: c.item.id, path: c.item.path });
      if (m.action === "html" && c) c.querySelector("button.wide").click();
      if (m.action === "kind") [...$("kinds").children].find((b) => b.dataset.kind === m.value).click();
      if (m.action === "annotate" && c) openAnnotate(c.item);
      if (m.action === "savePasted") {
        const p = [...list.children].find((x) => x.item && x.item.canSave);
        if (p) p.querySelector(".actions button.primary").click();
      }
      if (m.action === "drop" || m.action === "pasteEvent") {
        // Imagen sintética: la prueba no puede arrastrar desde el escritorio, pero sí pasar por el mismo código.
        const dt = new DataTransfer();
        for (const f of m.files || [m]) {
          const bin = atob(f.data);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          dt.items.add(new File([bytes], f.name, { type: f.mime }));
        }
        if (m.action === "drop") document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
        else document.body.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
      }
    } else if (m.type === "soundFailed") {
      const c = cardById(m.id);
      if (c) soundError(c, m.text ? T.soundFailed + ": " + m.text : T.soundFailed);
    }
  });
  // Ya escucho: que la extensión mande el historial (lo enviado antes de este punto se habría perdido).
  vscode.postMessage({ type: "ready" });
})();
