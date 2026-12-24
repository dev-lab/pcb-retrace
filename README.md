# PCB ReTrace

**Digitize, document, reverse engineer, and generate schematics for printed circuit boards entirely in your browser.**

[**Launch PCB ReTrace**](https://pcb.etaras.com/studio.html) | [**Examples Gallery**](https://dev-lab.github.io/pcb-retrace-examples/)

---

## 🔍 Overview
**PCB ReTrace** is a local-first web application designed for electronics engineers, repair technicians, and hardware hackers. It helps you move from a physical PCB to a digital representation using only photographs.

It runs 100% client-side using HTML5, Vanilla JS, and WebAssembly. Your photos, BOM, nets and schematics stay in your browser, and **no project data is uploaded to any PCB ReTrace server.** The only project content that can leave your browser is what you explicitly send to an AI provider you configured yourself (see [AI features](#-ai-features-optional)) and, if you set up sync, the data kept on the sync server you chose (see [Sync](#-sync-between-browsers-optional)). See also [Network access](#-network-access) for the libraries and analytics the pages load.

## ✨ Key Features

* **BOM Management:** Map components on board photos to a digital Bill of Materials.
* **Visual Inspection:** View multiple board layers (Top/Bottom) simultaneously.
* **Computer Vision Stitching:** Automatically align close-up macro shots with wide-angle reference photos using OpenCV.
* **X-Ray View:** Manually stitch Top and Bottom images to trace vias and through-holes across layers.
* **Netlist Tracing:** Click-to-trace connectivity with smart pin naming, and export to **KiCad** compatible netlists (`.net`) and SPICE netlists (`.cir`).
  * **Trace overlay:** nets are auto-routed between their pins and drawn over all photos (including the other side of the board), with an inactive-nets toggle and a re-route button.
  * **Net checker:** flags invalid `Ref.Pin` names, duplicate nodes and empty nets, and can merge conflicting nets.
* **Deep links for bug trackers:** copy a hyperlink to a component, a net, an image area or a part of the schematic as **Markdown, HTML or a plain URL**, with an automatically generated caption (for example `R12 (10k) — Mainboard / Multimeter X`). Paste it into Redmine, Jira, Bugzilla and similar systems; anyone with the device imported lands on exactly that spot. Links use names and relative image coordinates (not internal IDs), live in the URL fragment, are read-only and never download or import anything.
* **Schematic Generation (Schema ReTrace):** Generate and route schematic diagrams from traced nets.
  * **Interactive Editing:** Drag components, rotate/mirror them, replace symbols, edit pin mapping, with undo and keyboard shortcuts. *Re-route* keeps your layout; *Auto Layout* recomputes it.
  * **KiCad Libraries:** Import `.kicad_sym` libraries or ZIP archives (Settings → Symbol libraries) to assign standard symbols to components.
  * **Resolve symbols:** assign KiCad symbols to many components at once, from a selector in the BOM description (e.g. `[name:PMBT3904 pins:3]`), editable global rules (e.g. reference `C` → `Device:C`) or an exact Value match, as one undo step. Optional automatic mode for newly generated components (off by default).
  * **KiCad Schematic Export:** Export a generated schematic diagram to a **KiCad** compatible format (`.kicad_sch`).
* **Component identification, with or without AI:** identify a component from cropped photos using Google Gemini, Anthropic Claude, OpenAI, OpenRouter, any OpenAI-compatible endpoint such as your own Ollama, or Open WebUI (as a cancellable background job, so slow models are not cut off by proxy timeouts). Or skip AI entirely: look up the marking code printed on an SMD part in the offline **marking database**. Either way the matching **package** is shown as a KiCad footprint picture, and value, package and a KiCad symbol selector can be filled into the BOM.
* **Offline reference data:** SMD marking codes (device names) and a package catalogue (pictures of KiCad footprints) are imported once into your browser in the background, and used without any network access afterwards.
* **Integrated Tools:**
  * Resistor Color Code Decoder (3-6 bands)
  * Inductor Color Code Decoder
  * Air-core Coil Calculator
* **Backup and sharing:** export a device or a single board as a ZIP (images, BOM, nets, stitching, schematic layouts), optionally protected with an AES-256 passphrase; import by file, drag and drop, or URL. An import restores a snapshot: the boards in the file replace the local boards with the same id, they are never mixed with them. API keys, AI logs and the reference databases are never exported.
* **Sync between browsers (optional):** keep a device up to date on your computers and phones through **your own** Nextcloud/WebDAV or S3-compatible store (MinIO, ...). Automatic or on request per device, merged field by field, so two people can work on the same board at the same time. See [Sync](#-sync-between-browsers-optional).
* **Storage overview:** Settings → Storage shows what uses space in your browser and can request persistent storage.
* **Privacy First:** All project data is stored in your browser's IndexedDB. It is not uploaded anywhere unless you set up and use an AI profile or a sync server. Imported files are validated (identifiers and component, net and node names must be free of markup characters) and all imported text is escaped when displayed.

## 🤖 AI features (optional)

AI features are **off until you add a profile** in ⚙ Settings → AI. Identification also works **without AI** (see below).

* **What is sent:** only the cropped photos of the component you chose to identify, plus a fixed prompt (shown to you in full before every request), the reference designator and the optional hint you typed. Never your whole project.
* **Where it goes:** directly from your browser to the provider you configured. It does not pass through any PCB ReTrace server. **That provider's terms apply, whichever provider it is** (Google, Anthropic, OpenAI, OpenRouter and others): retention, logging and use of content for model training differ by provider and plan, and free tiers often allow training use (for example Google AI Studio free-tier keys). OpenRouter forwards requests to the model vendor you pick, so both sets of terms apply. Only a model on a server **you operate yourself** (for example Ollama or Open WebUI) keeps the images on your own machines.
* **Review step:** before every request you see the destination host and model, the exact crops and the exact prompt, and you press Send.
* **Request log:** Settings → AI keeps a local, metadata-only log (time, provider, model, size, status). Prompts, images and keys are never logged.
* **API keys:** stored encrypted in the browser's IndexedDB in a *vault*, either with a passphrase you choose (AES-GCM, key derived with PBKDF2) or with a non-extractable device key (no prompt). Keys are never included in device or board ZIP exports. Encryption protects against copied browser profiles and backups; it cannot protect against malicious scripts running on the page, so keep third-party scripts to a minimum and use keys with spending limits.
* **Your own models:** any OpenAI-compatible server works (for example Ollama with a vision model) via the Custom provider. For slow models behind a reverse proxy use the Open WebUI provider (base URL https://host/api). Browsers block plain `http://` endpoints from an `https://` page, so use HTTPS or run the app from `localhost`, and allow the app's origin in the server's CORS settings (`OLLAMA_ORIGINS` for Ollama).

## ☁ Sync between browsers (optional)

Keeps the same device up to date in several browsers (computer, phone, a colleague's) **without any PCB ReTrace server**. You provide the store; the browsers talk to it directly.

* **Stores:** Nextcloud / WebDAV, and S3-compatible object stores (MinIO, AWS S3, ...).
* **Set up (once per store):**
  1. *Settings → Security & Credentials* → add a credential. *Used for* = WebDAV or S3 / MinIO, *Server* = the address it may be sent to, user name (S3: access key), secret (Nextcloud: an app password; S3: the secret key).
  2. *Settings → Sync → Add server*: type, URL (S3: also bucket and region), folder, credential. Saving tests the connection (for S3 also conditional writes, and whether the browser can read ETags).
  3. In the *Devices* list choose the server for each device. The first sync shows a preview; if the device exists in both places with different content you choose which copy replaces the other (the two are never mixed).
* **Automatic or on request:** every device has an **Auto** checkbox (on by default). With Auto the current device syncs when you open it, when you come back to the tab or window, 4 seconds after your last edit (immediately when you leave the tab), and the server is checked every 30 seconds (every 2 seconds for 90 seconds after you come back, so work from another browser arrives quickly). With Auto off nothing leaves the browser until you press **☁ Sync** in the device toolbar (also in the ⋮ menu on phones); the button appears only for devices that sync somewhere, and its colour shows the state.
* **Merging:** against the state at the last sync, per record: BOM rows and layout positions field by field, net nodes one by one. Different components, nets or nodes edited in two browsers all survive; a node deleted in one browser stays deleted; an edit beats a delete. Only when both browsers change the *same field* differently does the newer one win, and the event is listed under *Settings → Sync → Conflicts*. A pull only refreshes what changed, keeps a half-drawn net and an edited BOM form, and leaves other boards alone.
* **Security:** data (photos included) is stored **unencrypted** on your server: use https and a server you trust. Credentials live in the vault, are bound to a purpose and a server (an AI key can never be offered to a sync server, nor the other way round), and are never exported. Background syncs never ask for a passphrase: if the vault is locked the button turns red and asks you to press it.
* **Nextcloud:** use an app password, and allow this page's origin (for example `https://pcb.etaras.com`) in the *WebAppPassword* app, with the request headers `Authorization, Depth, Content-Type, If-Match, If-None-Match, Destination, OC-Total-Length, Overwrite` and the methods `PROPFIND, MKCOL, PUT, DELETE, MOVE`. No proxy settings need to change: large photos go up in 512 KB chunks.
* **S3 / MinIO:** the server must allow this origin with the methods `GET, PUT, HEAD, DELETE`, the headers `Authorization, Content-Type, If-Match, If-None-Match, x-amz-content-sha256, x-amz-date`, and **expose `ETag`**. It must support conditional writes (checked when you save; sync would not be safe otherwise). Objects are uploaded in one request each, so a reverse proxy in front must accept photo-sized bodies (for example nginx `client_max_body_size`). If the ETag cannot be exposed, sync still works in a slower compatibility mode (marked on the server card). Use https; the clock of the device must be within about 15 minutes of the server's.
* **Housekeeping:** old versions of board data and replaced photos stay on the server until *Clean up server* (next to each device) removes what nothing refers to and is older than 24 hours. It also runs by itself every 25th revision.
* **Limits:** the two browsers see each other's work after a few seconds, not instantly; only the device you have open syncs in the background; changing a device's server (or a server's address, bucket or folder) makes the next sync a "first sync" again.

## 🏷 Identification without AI: markings and packages

* **Marking database:** an offline table of SMD marking codes (for example `W1M` on a SOT-23) and the devices they belong to. In the identify dialog choose *Search by marking (no AI)*, type the code, optionally the package and type, and pick a match. Look-alike characters (0/O, 1/I, 5/S, 8/B, W/M) are tried automatically. CSV columns: `marking, part_number, package, component_type, manufacturer, description`.
* **Package catalogue:** pictures of common packages (SOT-23, 0603, SOIC-8, TO-92 …) generated from the KiCad footprint libraries, with pad count, pitch and size. The package of a match, or any package you type, is shown with its picture so you can compare it with the photo.
* **Import:** both tables are imported automatically in the background the first time they are needed (at startup, when the identify dialog opens, or when you open their Settings page). Manage them in ⚙ Settings → Part markings / Packages. If you delete one, it is not downloaded again until you import it. They stay in your browser and are never part of exports.

## 🌐 Network access

Project data stays local, but the pages do make some requests:

* **Libraries from CDNs:** OpenCV.js and zip.js (jsDelivr) and the WireBender routing module (`dev-lab.github.io`). Without internet access these features do not load.
* **Google Analytics (gtag.js):** usage statistics.
* **Google Fonts:** loaded by the Schema page.
* **AI providers:** only when you configure a profile and press Send.
* **Sync server:** only when you add one in Settings → Sync and assign a device to it. The data goes straight from your browser to that server.

## 🚀 Getting Started

### Online
Simply visit the [GitHub Pages deployment](https://dev-lab.github.io/pcb-retrace/).

### Offline / Local Development
There are no build tools, so you can run it from the source, but it must be served over HTTP: the Schema page uses ES modules and Web Workers, which browsers do not run from `file://`.

1. Clone this repository:
   ```bash
   git clone https://github.com/dev-lab/pcb-retrace.git
   ```
2. Navigate to the `docs` folder (where the source code lives):
   ```bash
   cd pcb-retrace/docs
   ```
3. Start a simple local server and open <http://localhost:8000/studio.html>:
   ```bash
   python3 -m http.server 8000
   ```
   * *Camera access also needs a secure context (HTTPS or `localhost`).*
   * *OpenCV.js, zip.js and the WireBender module are currently loaded from CDNs, so a fully offline copy requires vendoring them and adjusting the script URLs (and the CSP in `studio.html` / `schema.html`).*

## 🔗 Sharing & Deep Links

### Links to a part of a device

Press **🔗** in the BOM form, the Images toolbar, a row of the Nets tab, or the Properties panel / context menu of the Schema view. PCB ReTrace builds a link such as:

`https://pcb.etaras.com/studio.html#link?dev=Multimeter%20X&board=Mainboard&comp=R12`

* **Names, not IDs:** `dev`, `board`, `comp`, `net`, `node` and `img` are names, matched case-insensitively. If several items share a name, the user is asked which one is meant.
* **Relative coordinates:** image positions (`x`, `y`, `span`) are fractions of the image size, so they work with any resolution and screen size. Schematic links address components and nets by name only.
* **Targets:** BOM row (`view=list`), image area (`view=map`), net in Inspect or Nets (`view=inspect` / `nets`), component or net in Schema (`view=schema`).
* **Formats:** Markdown, HTML (also copied as rich text) or plain URL, with an editable caption generated from what is linked.
* **Privacy and safety:** everything after `#` stays in the browser. Links are read-only: they navigate and select, but never import, download, delete, change settings or contact an AI provider. They are ignored inside frames. Anyone who can read a link can see the device, board, component and net names it contains. If the device is not in the browser, the user is told to import the ZIP first.

### Import links for a whole device

Host an exported ZIP on a public server (like GitHub Pages) and append `?import={URL}` to the studio address:
`https://pcb.etaras.com/studio.html?import=https://example.com/my-device.zip`

The URL must use `https://` (plain `http://` only for `localhost`), and PCB ReTrace shows the host and asks for confirmation before downloading. When a device already exists, boards missing from the file are removed after you confirm.

*(Note: The hosting server must support CORS by sending the `Access-Control-Allow-Origin: *` header).*

## 📂 Project Structure

This project follows a "Build-Free" architecture. All source code is located in the `/docs` folder to support GitHub Pages directly.

**Pages**
* `docs/index.html`: Landing page.
* `docs/studio.html`: The main application (BOM, Images, Nets, Inspect, Schema tabs, Settings).
* `docs/schema.html`: Schematic generation (embedded in Studio, or standalone for netlist files).
* `docs/guide.html`: User Guide.
* `docs/resistor.html`, `docs/inductor.html`, `docs/coil.html`: Component calculators.

## ⚖️ License & Commercial Use

This project is **Dual Licensed**:

1. **Open Source (AGPLv3):** Ideal for hobbyists, educational use, and open-source projects. You are free to use and modify the software, provided that any modifications are also made open source under the same terms.
2. **Commercial License:** For proprietary use, internal corporate deployment without copyleft restrictions, or integration into closed-source workflows, a commercial license is available.

Please see [LICENSE](LICENSE) for details.

For commercial licensing inquiries, please contact: Taras Greben <taras.greben@gmail.com>.

## 📦 Third-Party Libraries

* **OpenCV.js:** Computer Vision (Apache 2.0 License)
* **zip.js:** File compression/decompression (BSD 3-Clause License)
* **WireBender:** Routing library for schematic generation and the Inspect-view trace overlay (AGPLv3 or Commercial)
* **Adaptagrams:** Used by WireBender via `libavoid`, `libcola`, and `libvpsc` (LGPL 2.1 or later)
* **KiCad symbol libraries:** Redistributed symbol data bundled as `assets/kicad-symbols-master.zip`
* **KiCad footprint libraries:** Redistributed footprint data bundled as `assets/kicad-footprints-master.zip`

See [THIRD_PARTY_LICENSES.md](THIRD_PARTY_LICENSES.md) for full text.
