// Visor grande (pestaña del editor): imagen con zoom, antes/después y variantes en cuadrícula.
(function () {
  const vscode = acquireVsCodeApi();
  const T = JSON.parse(document.body.dataset.i18n); // textos ya traducidos por la extensión
  const viewerBar = document.getElementById("viewer-bar");
  const viewerBody = document.getElementById("viewer-body");
  const PIXEL_MAX = 256; // imágenes de este tamaño o menos se tratan como pixel art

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


  // ---------- visor ----------

  let redraw = null; // repinta al cambiar el tamaño de la pestaña
  let onKey = null; // atajos de teclado de la vista actual (tomas de audio)
  function showViewer(bar, body) {
    // Cada vista instala sus atajos y su repintado DESPUÉS de esto: los de la anterior no deben seguir vivos
    // (Ctrl+Enter en la imagen mandaría una anotación que ya no se ve).
    redraw = null;
    onKey = null;
    onAnnotDone = null;
    pendingAnnot = null;
    window.__annot = undefined;
    // Un audio sacado del documento seguiría sonando: se para antes de cambiar de vista.
    for (const m of viewerBody.querySelectorAll("audio, video")) m.pause();
    viewerBar.replaceChildren(...bar);
    viewerBody.replaceChildren(body);
  }

  /** Imagen ampliada con zoom y modo píxel. */
  function openImage(item) {
    const wrap = el("div", "zoom");
    const img = el("img", "checker");
    img.src = item.src;
    wrap.append(img);
    let scale = 0; // 0 = ajustar a la pantalla
    let pixel = false;
    const label = el("span", "zoomlabel");
    const apply = () => {
      const w = img.naturalWidth;
      const h = img.naturalHeight;
      if (!w) return;
      const fit = Math.min((window.innerWidth - 24) / w, (window.innerHeight - 70) / h);
      // Pixel art: ajustar a un múltiplo entero, que es lo único que se ve nítido.
      const s = scale || (pixel && fit >= 1 ? Math.floor(fit) : Math.min(fit, pixel ? fit : 1));
      img.style.width = w * s + "px";
      img.style.height = h * s + "px";
      img.classList.toggle("pixel", pixel);
      label.textContent = Math.round(s * 100) + "% · " + w + "×" + h;
      pixBtn.classList.toggle("on", pixel);
    };
    const zoom = (f) => () => {
      const cur = parseFloat(img.style.width) / img.naturalWidth || 1;
      scale = Math.max(0.1, Math.min(64, pixel ? Math.max(1, Math.round(cur * f)) : cur * f));
      apply();
    };
    const pixBtn = button("primitive-square", T.crisp, T.crispTip, () => {
      pixel = !pixel;
      apply();
    });
    img.onload = () => {
      pixel = img.naturalWidth <= PIXEL_MAX && img.naturalHeight <= PIXEL_MAX;
      apply();
    };
    showViewer(
      [
        button("zoom-out", "", T.zoomOut, zoom(0.5)),
        button("zoom-in", "", T.zoomIn, zoom(2)),
        button("screen-full", T.fit, T.fitTip, () => {
          scale = 0;
          apply();
        }),
        pixBtn,
        label,
        el("span", "spacer"),
        button("pencil", T.annotate, T.annotateTip, () => openAnnotate(item), "primary"),
      ],
      wrap,
    );
    redraw = apply;
  }

  /** Antes / después: barra deslizante sobre las dos versiones, o lado a lado. */
  function openCompare(item) {
    const versions = item.versions;
    let before = versions.length - 2;
    let mode = "slider";
    const pixel = { on: false };

    const select = el("select");
    versions.slice(0, -1).forEach((v, i) => {
      const o = el("option", "", "v" + (i + 1) + (v.timestamp ? " · " + time(v.timestamp) : ""));
      o.value = String(i);
      select.append(o);
    });
    select.value = String(before);
    select.title = T.versionTip;
    select.onchange = () => {
      before = Number(select.value);
      render();
    };

    const modeBtn = button("split-horizontal", T.sideBySide, T.modeTip, () => {
      mode = mode === "slider" ? "side" : "slider";
      modeBtn.replaceChildren(icon(mode === "slider" ? "split-horizontal" : "diff"), document.createTextNode(" " + (mode === "slider" ? T.sideBySide : T.slide)));
      render();
    });

    const body = el("div", "compare");
    function render() {
      body.replaceChildren();
      let stage = null; // solo en modo deslizante
      const a = versions[before];
      const b = versions[versions.length - 1];
      const imgA = el("img", "checker");
      const imgB = el("img", "checker");
      imgA.src = a.src;
      imgB.src = b.src;
      const labelA = "v" + (before + 1) + " (" + T.before + ")";
      const labelB = "v" + versions.length + " (" + T.now + ")";
      imgB.onload = () => {
        pixel.on = imgB.naturalWidth <= PIXEL_MAX && imgB.naturalHeight <= PIXEL_MAX;
        body.classList.toggle("pixel-mode", pixel.on);
        sizeStage();
      };
      if (mode === "side") {
        body.className = "compare side";
        for (const [img, label] of [[imgA, labelA], [imgB, labelB]]) {
          const fig = el("figure");
          fig.append(img, el("figcaption", "", label));
          body.append(fig);
        }
        return;
      }
      body.className = "compare slider";
      stage = el("div", "stage");
      imgB.classList.add("after");
      stage.append(imgA, imgB, el("span", "tag left", labelA), el("span", "tag right", labelB));
      const line = el("div", "line");
      stage.append(line);
      const range = el("input");
      range.type = "range";
      range.min = "0";
      range.max = "100";
      range.value = "50";
      range.title = T.dragTip;
      const set = () => {
        imgB.style.clipPath = "inset(0 0 0 " + range.value + "%)";
        line.style.left = range.value + "%";
      };
      range.oninput = set;
      // Arrastrar directamente sobre la imagen también mueve la barra.
      stage.onpointerdown = (ev) => {
        const move = (e) => {
          const r = stage.getBoundingClientRect();
          range.value = String(Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)));
          set();
        };
        move(ev);
        stage.setPointerCapture(ev.pointerId);
        stage.onpointermove = move;
        stage.onpointerup = () => (stage.onpointermove = null);
      };
      set();
      body.append(stage, range);
      function sizeStage() {
        if (!stage) return;
        const w = imgB.naturalWidth;
        const h = imgB.naturalHeight;
        if (!w) return;
        let s = Math.min((window.innerWidth - 24) / w, (window.innerHeight - 110) / h);
        if (pixel.on && s >= 1) s = Math.floor(s);
        else s = Math.min(s, 1);
        stage.style.width = w * s + "px";
        stage.style.height = h * s + "px";
      }
    }
    render();
    showViewer([select, modeBtn], body);
    redraw = render;
  }

  /**
   * Tomas de audio una debajo de otra. Al pasar de una a otra (play, o las teclas 1, 2, 3…) la nueva
   * arranca en el mismo segundo y la anterior se para: así se compara de verdad, A/B.
   */
  function openTakes(items) {
    const list = el("div", "takes");
    const players = [];
    const rows = [];
    items.forEach((it, i) => {
      const row = el("div", "take");
      const a = el("audio");
      a.src = it.src;
      a.controls = true;
      a.preload = "auto";
      // Un formato que este VS Code no reproduce (.m4a sin convertir): se dice en la fila en vez de dejar un reproductor muerto.
      a.onerror = () => {
        row.classList.add("broken");
        name.textContent = it.name + " — " + T.notPlayable;
      };
      a.addEventListener("play", () => {
        for (const o of players) {
          if (o !== a && !o.paused) {
            a.currentTime = o.currentTime;
            o.pause();
          }
        }
        rows.forEach((r) => r.classList.toggle("playing", r === row));
      });
      const name = el("span", "takename", it.name);
      name.title = it.name;
      row.append(el("span", "num", String(i + 1)), name, a,
        button("check", T.pick, T.pickTip, () => vscode.postMessage({ type: "pick", path: it.path }), "primary"));
      players.push(a);
      rows.push(row);
      list.append(row);
    });
    showViewer([el("span", "zoomlabel", T.takes.replace("{0}", items.length))], list);
    onKey = (ev) => {
      if (ev.ctrlKey || ev.metaKey || ev.altKey) return; // Ctrl+1 y compañía son de VS Code
      const n = Number(ev.key);
      if (!(n >= 1 && n <= players.length)) return;
      const next = players[n - 1];
      const cur = players.find((p) => !p.paused);
      if (cur === next) return;
      if (cur) {
        next.currentTime = cur.currentTime;
        cur.pause();
      }
      const p = next.play();
      if (p && p.catch) p.catch(() => {}); // si no se puede reproducir, ya lo dice su fila (onerror)
    };
  }

  /** Variantes en cuadrícula: se elige una y se le dice a Claude. Si todo son audios, tomas A/B. */
  function openGrid(items) {
    if (items.every((it) => it.kind === "audio")) return openTakes(items);
    const grid = el("div", "grid");
    for (const it of items) {
      const fig = el("figure");
      if (it.kind === "audio") {
        const a = el("audio");
        a.src = it.src;
        a.controls = true;
        fig.append(a, el("figcaption", "", it.name));
        fig.append(button("check", T.pick, T.pickTip, () => vscode.postMessage({ type: "pick", path: it.path }), "primary"));
        grid.append(fig);
        continue;
      }
      const img = el("img", "checker");
      img.src = it.src;
      img.onload = () => {
        if (img.naturalWidth <= PIXEL_MAX && img.naturalHeight <= PIXEL_MAX) img.classList.add("pixel");
      };
      img.onclick = () => openImage(it);
      fig.append(img, el("figcaption", "", it.name));
      fig.append(button("check", T.pick, T.pickTip, () => {
        vscode.postMessage({ type: "pick", path: it.path });
      }, "primary"));
      grid.append(fig);
    }
    grid.style.setProperty("--cols", String(Math.min(items.length, items.length === 4 ? 2 : 3)));
    showViewer([el("span", "zoomlabel", T.variants.replace("{0}", items.length))], grid);
  }


  // ---------- anotar → Claude ----------

  const MARK_COLOR = "#e5484d";
  let annotSeq = 0; // para emparejar la respuesta «annotateSrc» con la petición vigente

  /** Pide la imagen como data: (el lienzo no puede exportar una imagen servida desde el disco) y abre el editor de marcas. */
  function openAnnotate(item) {
    const id = ++annotSeq;
    showViewer([el("span", "zoomlabel", T.loading)], el("div", "zoom"));
    if (item.src && item.src.startsWith("data:")) return annotate(item, item.src);
    pendingAnnot = { id, item };
    vscode.postMessage({ type: "annotateSrc", id, itemId: item.id, path: item.path });
  }
  let pendingAnnot = null;

  /** Dibuja las marcas sobre un contexto 2D. f: escala de la imagen a la pantalla; lw: grosor en píxeles de pantalla. */
  function drawMarks(g, marks, f, lw) {
    g.lineWidth = lw;
    g.strokeStyle = MARK_COLOR;
    g.fillStyle = MARK_COLOR;
    g.lineCap = "round";
    g.lineJoin = "round";
    const r = Math.max(9, lw * 3.2);
    for (const m of marks) {
      const p = m.at.map((v) => v * f);
      let bx, by; // dónde va el número
      if (m.kind === "box") {
        g.strokeRect(Math.min(p[0], p[2]), Math.min(p[1], p[3]), Math.abs(p[2] - p[0]), Math.abs(p[3] - p[1]));
        bx = Math.min(p[0], p[2]);
        by = Math.min(p[1], p[3]);
      } else if (m.kind === "arrow") {
        const ang = Math.atan2(p[3] - p[1], p[2] - p[0]);
        const head = lw * 4 + 8;
        g.beginPath();
        g.moveTo(p[0], p[1]);
        g.lineTo(p[2], p[3]);
        g.moveTo(p[2], p[3]);
        g.lineTo(p[2] - head * Math.cos(ang - 0.45), p[3] - head * Math.sin(ang - 0.45));
        g.moveTo(p[2], p[3]);
        g.lineTo(p[2] - head * Math.cos(ang + 0.45), p[3] - head * Math.sin(ang + 0.45));
        g.stroke();
        bx = p[0];
        by = p[1];
      } else {
        bx = p[0];
        by = p[1];
      }
      g.beginPath();
      g.arc(bx, by, r, 0, Math.PI * 2);
      g.fillStyle = MARK_COLOR;
      g.fill();
      g.lineWidth = Math.max(1.5, lw / 2);
      g.strokeStyle = "#fff";
      g.stroke();
      g.lineWidth = lw;
      g.strokeStyle = MARK_COLOR;
      g.fillStyle = "#fff";
      g.font = "bold " + Math.round(r * 1.15) + "px sans-serif";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(String(m.n), bx, by + 1);
      g.fillStyle = MARK_COLOR;
    }
  }

  /** Tamaño real de la imagen. Un SVG sin width/height no lo tiene: se saca de su viewBox (a 1024 de ancho). */
  function naturalSize(img, src) {
    if (img.naturalWidth && img.naturalHeight) return [img.naturalWidth, img.naturalHeight];
    try {
      const m = /^data:image\/svg\+xml;base64,(.*)$/.exec(src);
      const vb = m && /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(atob(m[1]));
      if (vb && +vb[1] > 0 && +vb[2] > 0) return [1024, Math.round((1024 * +vb[2]) / +vb[1])];
    } catch (err) {
      console.warn("Visor: can't read the SVG size", err);
    }
    return [1024, 768];
  }

  function annotate(item, src) {
    const marks = []; // { n, kind, at: [...] en píxeles de la imagen, note }
    let tool = "box";
    let draft = null;
    const wrap = el("div", "annot");
    const stage = el("div", "annot-stage");
    const img = el("img", "checker");
    img.src = src;
    const layer = el("canvas", "annot-layer");
    stage.append(img, layer);
    const side = el("div", "annot-side");
    const help = el("p", "annot-help", T.annotHelp);
    const notes = el("div", "annot-notes");
    const general = el("textarea", "annot-general");
    general.placeholder = T.generalNote;
    general.rows = 3;
    const status = el("p", "annot-status");
    const sendBtn = button("send", T.send, T.sendTip, () => send(), "primary");
    side.append(help, notes, general, sendBtn, status);
    wrap.append(stage, side);

    let f = 1; // escala imagen → pantalla
    let nw = 0;
    let nh = 0;
    let pixel = false;
    function layout() {
      [nw, nh] = naturalSize(img, src);
      const narrow = window.innerWidth <= 700; // las notas van debajo de la imagen
      const availW = Math.max(200, wrap.clientWidth - (narrow ? 24 : side.offsetWidth + 40));
      const availH = Math.max(200, window.innerHeight - 70);
      const fit = Math.min(availW / nw, availH / nh);
      pixel = nw <= PIXEL_MAX && nh <= PIXEL_MAX;
      f = pixel && fit >= 1 ? Math.floor(fit) : Math.min(fit, 1);
      img.classList.toggle("pixel", pixel);
      img.style.width = layer.style.width = nw * f + "px";
      img.style.height = layer.style.height = nh * f + "px";
      layer.width = Math.round(nw * f * devicePixelRatio);
      layer.height = Math.round(nh * f * devicePixelRatio);
      paint();
    }
    function paint() {
      const g = layer.getContext("2d");
      g.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      g.clearRect(0, 0, layer.width, layer.height);
      drawMarks(g, draft ? [...marks, draft] : marks, f, 3);
    }
    function renumber() {
      marks.forEach((m, i) => (m.n = i + 1));
      notes.replaceChildren(
        ...marks.map((m) => {
          const row = el("div", "annot-row");
          const input = el("input");
          input.value = m.note || "";
          input.placeholder = T.markNote;
          input.oninput = () => (m.note = input.value);
          input.onkeydown = (ev) => {
            if (ev.key === "Enter" && !ev.ctrlKey && !ev.metaKey) general.focus();
          };
          m.input = input;
          row.append(el("span", "num", String(m.n)), input, button("close", "", T.remove, () => {
            marks.splice(marks.indexOf(m), 1);
            renumber();
          }));
          return row;
        }),
      );
      sendBtn.disabled = !marks.length && !general.value.trim();
      paint();
    }
    general.oninput = () => (sendBtn.disabled = !marks.length && !general.value.trim());
    sendBtn.disabled = true;

    const toImage = (ev) => {
      const r = layer.getBoundingClientRect();
      return [Math.max(0, Math.min(nw, (ev.clientX - r.left) / f)), Math.max(0, Math.min(nh, (ev.clientY - r.top) / f))];
    };
    layer.onpointerdown = (ev) => {
      if (ev.button !== 0) return;
      const [x, y] = toImage(ev);
      draft = { n: marks.length + 1, kind: tool, at: tool === "pin" ? [x, y] : [x, y, x, y] };
      layer.setPointerCapture(ev.pointerId);
      paint();
    };
    layer.onpointermove = (ev) => {
      if (!draft || draft.kind === "pin") return;
      const [x, y] = toImage(ev);
      draft.at[2] = x;
      draft.at[3] = y;
      paint();
    };
    layer.onpointerup = () => {
      if (!draft) return;
      const d = draft;
      draft = null;
      // Un clic sin arrastrar con la caja o la flecha: se entiende como «aquí» (número).
      if (d.kind !== "pin" && Math.hypot((d.at[2] - d.at[0]) * f, (d.at[3] - d.at[1]) * f) < 6) {
        d.kind = "pin";
        d.at = d.at.slice(0, 2);
      }
      marks.push(d);
      renumber();
      d.input && d.input.focus();
    };

    const tools = {};
    const toolBtn = (kind, iconName, label) => {
      const b = button(iconName, label, T.toolTip, () => {
        tool = kind;
        for (const k in tools) tools[k].classList.toggle("on", k === kind);
      });
      tools[kind] = b;
      return b;
    };
    const bar = [
      toolBtn("box", "primitive-square", T.box),
      toolBtn("arrow", "arrow-right", T.arrow),
      toolBtn("pin", "location", T.pin),
      button("discard", "", T.undo, () => {
        marks.pop();
        renumber();
      }),
      button("trash", "", T.clearMarks, () => {
        marks.length = 0;
        renumber();
      }),
      el("span", "spacer"),
      button("arrow-left", T.back, "", () => openImage(item)),
    ];
    tools.box.classList.add("on");

    function send() {
      if (!nw || sendBtn.disabled) return;
      // Copia a tamaño real: la imagen con las marcas encima, gruesas en proporción a la imagen. Una imagen pequeña
      // (sprite, icono) se amplía a un múltiplo entero, o las marcas la taparían; las posiciones siguen en sus píxeles.
      const k = Math.max(nw, nh) < 400 ? Math.max(1, Math.floor(512 / Math.max(nw, nh))) : 1;
      const out = document.createElement("canvas");
      out.width = nw * k;
      out.height = nh * k;
      const g = out.getContext("2d");
      if (!g) {
        status.textContent = T.tooBigToAnnotate;
        return;
      }
      g.imageSmoothingEnabled = !pixel;
      g.drawImage(img, 0, 0, nw * k, nh * k);
      drawMarks(g, marks, k, Math.max(3, Math.round(Math.max(nw * k, nh * k) / 320)));
      let png;
      try {
        png = out.toDataURL("image/png");
        // Una foto enorme en PNG pasa del límite: en JPEG ocupa mucho menos.
        if (png.length > 50 * 1024 * 1024) png = out.toDataURL("image/jpeg", 0.92);
      } catch (err) {
        status.textContent = T.cantAnnotate;
        return;
      }
      if (png.length < 100) {
        // «data:,»: el lienzo era más grande de lo que el navegador permite.
        status.textContent = T.tooBigToAnnotate;
        return;
      }
      sendBtn.disabled = true;
      status.textContent = T.loading;
      vscode.postMessage({
        type: "annotated", png, w: nw, h: nh, scale: k, path: item.path, name: item.name, note: general.value,
        marks: marks.map((m) => ({ kind: m.kind, at: m.at, note: m.note || "" })),
      });
    }
    showViewer(bar, wrap);
    onAnnotDone = (how) => {
      status.textContent = how === "clipboard" ? T.copiedOk : how === "terminal" || how === "shell" || how === "chat" ? T.sentOk : T.sendFailed;
      sendBtn.disabled = false;
    };
    onKey = (ev) => {
      const typing = ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA");
      if ((ev.ctrlKey || ev.metaKey) && ev.key === "Enter") return send();
      if (!typing && (ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        ev.preventDefault();
        marks.pop();
        renumber();
      }
    };
    img.onload = () => {
      layout();
      vscode.postMessage({ type: "annotReady" }); // para la prueba automática
    };
    img.onerror = () => showViewer([button("arrow-left", T.back, "", () => openImage(item))], el("p", "annot-help", T.cantAnnotate));
    redraw = layout;
    if (img.complete && img.naturalWidth) img.onload();
    // Para la prueba automática.
    window.__annot = { marks, general, send, renumber, ready: () => nw > 0 && img.complete };
  }
  let onAnnotDone = null;

  window.addEventListener("resize", () => redraw && redraw());
  window.addEventListener("keydown", (ev) => onKey && onKey(ev));

  window.addEventListener("message", (ev) => {
    const m = ev.data;
    // Respuestas a peticiones del propio visor: no cambian de vista.
    if (m.type === "annotateSrc") {
      if (!pendingAnnot || pendingAnnot.id !== m.id) return;
      const it = pendingAnnot.item;
      pendingAnnot = null;
      if (m.src) annotate(it, m.src);
      else showViewer([button("arrow-left", T.back, "", () => openImage(it))], el("p", "annot-help", T.cantAnnotate + (m.reason ? " " + m.reason : "")));
      return;
    }
    if (m.type === "annotatedDone") return onAnnotDone && onAnnotDone(m.how);
    if (m.type === "debugAnnot") {
      // La prueba automática dibuja marcas sin ratón; espera a que el editor y su imagen estén listos.
      let tries = 0;
      const go = () => {
        const a = window.__annot;
        if (!(a && a.ready()) && ++tries < 150) return setTimeout(go, 100);
        if (!a) return;
        for (const mk of m.marks) a.marks.push({ n: a.marks.length + 1, ...mk });
        a.renumber();
        a.general.value = m.note || "";
        a.general.oninput();
        a.send();
      };
      go();
      return;
    }
    redraw = null;
    onKey = null;
    if (m.type === "image") openImage(m.item);
    else if (m.type === "compare") openCompare(m.item);
    else if (m.type === "grid") openGrid(m.items);
    else if (m.type === "annotate") openAnnotate(m.item);
  });
  vscode.postMessage({ type: "viewerReady" });
})();
