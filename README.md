# Visor for Claude Code — image viewer, paste & annotate over SSH, video & audio preview

> Unofficial. Not affiliated with Anthropic.

[![VS Code Marketplace](https://vsmarketplacebadges.dev/version-short/tato9689.visor-for-claude-code.svg)](https://marketplace.visualstudio.com/items?itemName=tato9689.visor-for-claude-code)
[![Installs](https://vsmarketplacebadges.dev/installs-short/tato9689.visor-for-claude-code.svg)](https://marketplace.visualstudio.com/items?itemName=tato9689.visor-for-claude-code)
[![Open VSX](https://img.shields.io/open-vsx/v/tato9689/visor-for-claude-code?label=Open%20VSX)](https://open-vsx.org/extension/tato9689/visor-for-claude-code)
[![License: MIT](https://img.shields.io/github/license/tato9689/visor-claude-code-image-preview)](LICENSE)

**Install:** `code --install-extension tato9689.visor-for-claude-code` · [Marketplace](https://marketplace.visualstudio.com/items?itemName=tato9689.visor-for-claude-code) · [Open VSX](https://open-vsx.org/extension/tato9689/visor-for-claude-code)

See what Claude Code sees. **Image, SVG, HTML, video and audio preview for Claude Code**: a side panel in VS Code (and Cursor, VSCodium, Windsurf) that shows, live, the files Claude Code reads, creates or sends you — including when Claude runs on a remote server over **Remote-SSH**.

Claude sees every picture it reads; you often don't, especially for files made from the terminal, on a remote server, or in formats the chat doesn't render (SVG, HTML, video, audio). Visor keeps all of it in one place, with history.

And it works the other way too: **paste a screenshot into the panel and Claude gets it, even over Remote-SSH**, or mark up an image and send it back with your notes. Getting Claude Code's *“no image over SSH · copy the file over, paste its path”*? Paste it into Visor instead: it does the copying for you.

![Visor showing a before/after slider next to Claude Code's terminal](docs/screenshot-before-after.png)

![Demo](docs/demo.gif)

## Features

- **Paste screenshots for Claude, also over Remote-SSH.** Click the panel and press Ctrl+V, or drag an image from your computer onto it **holding Shift** (VS Code only hands dropped files to extension panels with Shift held). The image is saved on the machine where Claude runs, in the project's `.visor/` folder (it gets its own `.gitignore`), and its path is typed for Claude. No `scp`, no `/tmp` that disappears. With no folder open in VS Code, it goes to a per-user temporary folder instead.
- **Annotate and send back.** Draw boxes, arrows and numbers on any image, write a note for each one, and Claude gets an annotated copy plus every mark's position in pixels and your notes.
- **Images you pasted into Claude's chat** (`[Image #N]`) show up in the panel, so you can see what you actually sent. *Save as file* keeps it in the project (Claude Code only stores it in a temporary folder) and copies its path.
- **Live panel** with everything Claude reads or generates: images, SVG, HTML, video, audio and PDF. Includes files created from the terminal (image generators, scripts), by **MCP tools** (fal, Gemini and similar) and by **subagents**. Two Claude sessions in the same project are followed together.
- **Files Claude sends you.** When Claude uses *SendUserFile* (Remote Control, cloud sessions), the files show up as *sent to you*, with Claude's caption.
- **Before / after.** When Claude redoes an image, compare the old and new version with a slider or side by side. Older versions are kept automatically, even after the file is overwritten.
- **Ask for a change.** The *Change* button (or right-click on a card) types the file path into Claude's terminal, so you only add what you want changed. Visor finds the terminal where Claude runs even when its title is a task summary. Using the Claude Code extension's chat panel instead? A project file goes in as an @-mention; anything longer is copied for you to paste. If Visor can't tell which terminal is Claude's, it never types text a shell could run: it copies it instead. `visor.sendTo` lets you choose: terminal, chat or clipboard.
- **Compare variants.** Select several images, see them in a grid and pick one: *"I'll keep this one"* is sent to Claude.
- **Pixel art mode.** Small images (sprites, icons) are scaled up crisp, at whole-number zoom, over a transparency checkerboard.
- **Audio takes, A/B.** Audio cards show the waveform and length. Select two or more takes and compare them: switching takes (click, or keys 1, 2, 3…) keeps the same second, so you really hear the difference. Pick one and Claude is told.
- **PDF.** A card to open the PDF Claude just made.
- **Filters**: images / video / audio / docs (HTML and PDF), search by name, only today.
- **HTML preview** in a sandboxed tab with scripts **off** by default. Local images, CSS and scripts next to the HTML file are loaded too.
- **Speaks your VS Code language.** English by default, Spanish included; more languages are just a JSON file in `l10n/`.
- **Video and audio with sound.** VS Code plays MP3, WAV, FLAC and Ogg directly. For AAC (most `.mp4` videos and `.m4a` files) the extension makes a playable copy with `ffmpeg` if you have it.

## How it works

The extension runs next to Claude Code (on the remote host when you use Remote-SSH) and follows the session transcript in `~/.claude/projects/`. When Claude reads an image, writes an SVG or HTML file, or a terminal command produces a media file, it shows up in the panel.

If the panel stays empty, open **Output → Visor**: it says which session it is following and what it found. When the current project has no session yet, the panel shows the latest one from another project and says so at the top.

- No servers, no ports, no API keys. It only reads local files, and only writes the images you paste or annotate: in the project's `.visor/` (or `visor.saveFolder`, a per-machine setting: under Remote-SSH set it in the *Remote* settings), or in a private temporary folder when no folder is open.
- Copies of previous image versions are stored in the extension's own storage and cleaned up after 30 days.

## Install

- **VS Code Marketplace:** search for *Visor* in the Extensions view, or open [the listing](https://marketplace.visualstudio.com/items?itemName=tato9689.visor-for-claude-code).
- **Open VSX** (VSCodium, Cursor, Windsurf…): [open-vsx.org/extension/tato9689/visor-for-claude-code](https://open-vsx.org/extension/tato9689/visor-for-claude-code).
- **Manual:** download the `.vsix` from [Releases](https://github.com/tato9689/visor-claude-code-image-preview/releases), then Extensions → `…` → **Install from VSIX…**.

When Claude Code runs on a remote host over Remote-SSH, install it there (VS Code offers *Install in SSH: …*).

## Status

Early version (0.4.x). Feedback and issues welcome. If Visor is useful to you, a rating on the [Marketplace](https://marketplace.visualstudio.com/items?itemName=tato9689.visor-for-claude-code&ssr=false#review-details) or [Open VSX](https://open-vsx.org/extension/tato9689/visor-for-claude-code/reviews) (or a star on GitHub) is the best way to help other people find it. After a week of real use the extension asks once; set `visor.askForReview` to `false` to turn that off. Ideas for what Visor should do next: `…` menu in the panel → **Suggest an improvement**, or [open an idea on GitHub](https://github.com/tato9689/visor-claude-code-image-preview/issues/new?template=idea.yml).

Icons: [Codicons](https://github.com/microsoft/vscode-codicons) by Microsoft, CC BY 4.0.

---

**En español:** panel lateral para VS Code que enseña en vivo las imágenes, SVG, HTML, vídeos, audios y PDF que Claude Code lee, genera o te manda, también por Remote-SSH. Compara antes/después, elige entre variantes, compara tomas de audio A/B, pide cambios con un clic y ve el pixel art nítido. Y al revés: pega una captura en el panel o arrástrala con Shift (también por Remote-SSH) o anota una imagen, y le llega a Claude con tus notas.
