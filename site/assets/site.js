// The HTML works without scripts. All controls operate locally in the browser.
(() => {
  const root = new URL("../", document.currentScript.src);
  const local = path => new URL(path, root).href;
  const built = document.body.hasAttribute("data-guides");
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  function addCopy(source) {
    const box = make("div", "", "snippet");
    source.before(box);
    const button = make("button", "Copy", "copy");
    button.type = "button";
    button.setAttribute("aria-live", "polite");
    box.append(source, button);
    let timer;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(source.textContent.trim());
        button.textContent = "Copied";
      } catch {
        // Clipboard permission denied or an insecure HTTP preview.
        const range = document.createRange();
        range.selectNodeContents(source);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        button.textContent = "Selected";
      }
      clearTimeout(timer);
      timer = setTimeout(() => { button.textContent = "Copy"; }, 2000);
    });
  }
  document.querySelectorAll("pre:has(code[class*='language-']), .steps pre, [data-copy]").forEach(addCopy);

  const setup = document.querySelector("#configure");
  if (setup) {
    const demo = setup.dataset.demo === "berlin";
    const name = demo ? "berlin-bureau" : "daftari";
    const path = setup.querySelector("#path");
    const hint = setup.querySelector("#hint");
    const originalHint = hint.textContent;
    const config = setup.querySelector("#config");
    const copy = setup.querySelector(".copy");
    const target = setup.querySelector("#target");
    function configure() {
      const value = path.value.trim();
      const invalid = value.length > 0 && !/^(?:\/|[a-z]:[\\/]|\\\\)/i.test(value);
      path.setAttribute("aria-invalid", String(invalid));
      hint.textContent = invalid ? "Use a full path starting with / or a drive such as C:\\." : originalHint;
      const codex = setup.elements.client.value === "codex";
      target.replaceChildren(
        codex ? "Add this table to " : "Merge this server into ",
        make("code", codex ? "~/.codex/config.toml" : "claude_desktop_config.json"), "."
      );
      const args = ["-y", "daftari@latest", "--vault", value || path.placeholder,
        "--user", demo ? "analyst" : "me", "--role", demo ? "reader" : "admin"];
      if (codex) {
        const lines = [];
        for (let i = 0; i < args.length; i += 2) {
          lines.push("  " + JSON.stringify(args[i]) + ", " + JSON.stringify(args[i + 1]));
        }
        config.textContent = '[mcp_servers.' + name + ']\ncommand = "npx"\nargs = [\n' + lines.join(",\n") + "\n]";
      } else {
        config.textContent = JSON.stringify({ mcpServers: { [name]: { command: "npx", args } } }, null, 2);
      }
      copy.disabled = invalid || !value;
      copy.title = copy.disabled ? "Enter a full vault path first" : "Copy configuration";
      copy.textContent = "Copy";
    }
    setup.hidden = false;
    setup.addEventListener("input", configure);
    setup.addEventListener("submit", e => e.preventDefault());
    configure();
  }

  let pronunciation;
  for (const link of document.querySelectorAll('a[href$="media/daftari.mp3"]')) {
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      pronunciation ??= new Audio(link.href);
      pronunciation.currentTime = 0;
      pronunciation.play().catch(() => location.assign(link.href));
    });
  }

  if (!window.HTMLDialogElement) return;
  function openDialog(label, className) {
    const dialog = make("dialog", "", className);
    dialog.setAttribute("aria-label", label);
    const close = make("button", "×", "close");
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("click", e => {
      if (e.target !== dialog) return;
      const r = dialog.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dialog.close();
    });
    dialog.addEventListener("close", () => {
      dialog.querySelector("video")?.pause();
      dialog.remove();
    });
    document.body.append(dialog);
    return { dialog, close };
  }

  // Link the scene in the player to the evidence or command on screen.
  // The transcripts also work in the other direction via #t= media fragments.
  const berlin = [
    [0, "Open the case", "berlin.html"],
    [5, "Read FR-014", "berlin.html#fr-014"],
    [10, "Check the go order", "berlin.html#directive"],
    [18.8, "Read FR-021", "berlin.html#fr-021"],
    [29, "Inspect the tool result", "berlin.html#evidence"],
    [35, "Read FR-027", "berlin.html#fr-027"],
    [40, "Make your call", "berlin.html#decision"]
  ];
  const helios = [
    [0, "Create a practice vault", "index.html#quickstart"],
    [15.3, "Configure your client", "docs/getting-started.html#2-connect-one-client"],
    [25.3, "Find the pricing note", "docs/getting-started.html#3-find-the-answer-and-the-gap"],
    [30.6, "Inspect the pricing note", "docs/getting-started.html#inspect-the-pricing-note"],
    [44.5, "Save your first draft", "docs/getting-started.html#4-save-a-draft"]
  ];

  function addCaptions(video, key) {
    if (location.protocol === "file:" && window.VTTCue) {
      const loadCues = () => {
        const track = video.addTextTrack("captions", "English", "en");
        for (const [start, end, text, line] of window.daftariCaptions[key]) {
          const cue = new VTTCue(start, end, text);
          if (line !== null) {
            cue.snapToLines = false;
            cue.line = line;
          }
          track.addCue(cue);
        }
        track.mode = "showing";
      };
      if (window.daftariCaptions) return loadCues();
      const script = make("script");
      script.src = local("docs/captions.js");
      script.onload = loadCues;
      document.head.append(script);
      return;
    }
    const track = make("track");
    track.kind = "captions";
    track.srclang = "en";
    track.label = "English";
    track.src = local("media/" + key + ".vtt");
    track.default = true;
    video.append(track);
  }

  // No video is requested until a reader asks to watch it.
  document.querySelectorAll("[data-film]").forEach(link => {
    link.addEventListener("click", event => {
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const key = link.dataset.film;
      const title = key === "berlin" ? "Berlin Bureau" : "Your first vault";
      const { dialog, close } = openDialog(title, "film");
      const heading = make("div", "", "row");
      heading.append(make("h2", title), close);
      const video = make("video");
      video.controls = true;
      video.playsInline = true;
      video.setAttribute("aria-label", title);
      video.poster = local("media/" + key + ".webp");
      video.src = link.href;
      addCaptions(video, key);
      // WebKit can select an empty forced track from the MP4 in preference to
      // the default captions. Restore the default once, then honor the viewer.
      video.addEventListener("playing", () => {
        const captions = Array.from(video.textTracks)
          .filter(track => track.kind === "subtitles" || track.kind === "captions");
        if (captions.length && !captions.some(track => track.mode === "showing")) {
          captions[0].mode = "showing";
        }
      }, { once: true });
      const footer = make("div", "", "row");
      const transcript = make("a", "Read transcript");
      transcript.href = (built ? local("docs/walkthroughs.html") : "https://github.com/mavaali/daftari/blob/main/docs/walkthroughs.md")
        + (key === "berlin" ? "#berlin-bureau" : "#your-first-vault");
      const download = make("a", "Download MP4");
      download.href = local("media/" + key + ".mp4");
      download.download = key + ".mp4";
      footer.append(transcript, download);
      const follow = make("div", "", "follow");
      const jump = make("a", "", "text-link");
      follow.append(make("span", "Try it", "micro"), jump);
      const scenes = key === "berlin" ? berlin : helios;
      let current;
      function sync() {
        // A changing target must never move from under a focused reader.
        if (document.activeElement === jump || jump.matches(":hover")) return;
        const scene = scenes.findLast(([start]) => start <= video.currentTime);
        if (current === scene || !scene) return;
        current = scene;
        jump.textContent = scene[1];
        jump.href = local(scene[2]);
      }
      sync();
      video.addEventListener("timeupdate", sync);
      jump.addEventListener("blur", sync);
      jump.addEventListener("mouseleave", sync);
      jump.addEventListener("click", () => dialog.close());
      dialog.append(heading, video, follow, footer);
      dialog.showModal();
      video.play().catch(() => { /* Native controls remain available. */ });
    });
  });

  // The build supplies a static section index. Load it only on the first search.
  const find = document.querySelector(".find");
  if (!built || !find) return;
  find.hidden = false;
  let index;
  function loadIndex() {
    if (!index) {
      index = new Promise((resolve, reject) => {
        const script = make("script");
        script.src = local("docs/search.js");
        script.onload = () => resolve(window.daftariGuides);
        script.onerror = reject;
        document.head.append(script);
      });
    }
    return index;
  }
  async function search() {
    const { dialog, close } = openDialog("Search documentation", "lookup");
    const field = make("input");
    field.type = "search";
    field.autocomplete = "off";
    field.placeholder = "Search guides, tools and examples…";
    field.setAttribute("aria-label", "Search documentation");
    const row = make("div", "", "row");
    row.append(field, close);
    const note = make("p", "Loading guides…");
    note.setAttribute("role", "status");
    const results = make("ol");
    dialog.append(row, note, results);
    dialog.showModal();
    field.focus();

    let entries;
    try {
      entries = await loadIndex();
    } catch {
      index = undefined;
      note.textContent = "Couldn’t load the search index. ";
      const all = make("a", "Browse all guides");
      all.href = local("docs/index.html");
      note.append(all);
      return;
    }

    function update() {
      const terms = field.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      const matches = [];
      for (const [path, guide, section, words] of entries) {
        if (!terms.length && section) continue;
        const title = (section + " " + guide).toLowerCase();
        const text = title + " " + words;
        if (!terms.every(term => text.includes(term))) continue;
        const score = terms.reduce((sum, term) => sum + (title.includes(term) ? 5 : 1), 0);
        matches.push({ path, guide, section, score });
      }
      matches.sort((a, b) => b.score - a.score);
      results.replaceChildren();
      note.textContent = !terms.length ? "Browse guides" : !matches.length ? "No matches. Try a tool name or a shorter phrase."
        : matches.length > 12 ? "Top 12 of " + matches.length + " matches" : matches.length + (matches.length === 1 ? " match" : " matches");
      for (const { path, guide, section } of matches.slice(0, 12)) {
        const link = make("a", section || guide);
        if (section) link.append(make("small", guide));
        link.href = local(path);
        link.addEventListener("click", () => dialog.close());
        const item = make("li");
        item.append(link);
        results.append(item);
      }
      results.scrollTop = 0;
    }
    field.addEventListener("input", update);
    dialog.addEventListener("keydown", event => {
      const links = Array.from(results.querySelectorAll("a"));
      const current = links.indexOf(document.activeElement);
      if (event.key === "Enter" && document.activeElement === field) links[0]?.click();
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const next = current + (event.key === "ArrowDown" ? 1 : -1);
        (links[next] || field).focus();
      }
    });
    update();
  }
  find.addEventListener("click", search);
  document.addEventListener("keydown", event => {
    if (event.key !== "/" || event.altKey || event.ctrlKey || event.metaKey ||
        event.defaultPrevented || event.target.closest("input, textarea, select, [contenteditable], dialog") ||
        document.querySelector("dialog[open]")) return;
    event.preventDefault();
    find.focus();
    search();
  });
})();
