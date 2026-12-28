// Refresh site/docs for the static Pages host. Run from the repository root:
// node --import tsx scripts/build-site.mjs [--check]
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { posix as path } from "node:path";
import { strToU8, zipSync } from "fflate";
import { addTension } from "../src/curation/tension.ts";
import { disagreement, exhibits } from "../examples/berlin-bureau/demo.mjs";
import { load } from "js-yaml";
import { escHtml as esc, jsonForScript, renderDocBody } from "../src/view/render.ts";

const check = process.argv.includes("--check");
const read = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");
const repo = "https://github.com/mavaali/daftari";
const source = repo + "/blob/main/";
const bureau = "examples/berlin-bureau";
const pages = new Map();
const guides = [
  ["Start here", [
    ["index", "All guides", "docs/README.md"],
    ["getting-started", "First vault"],
    ["worked-example", "Build a forecast"],
    ["walkthroughs", "Videos and transcripts"],
    ["berlin-bureau", "Berlin Bureau", bureau + "/README.md"],
    ["berlin-conventions", "Bureau conventions", bureau + "/WIKI.md"],
    ["berlin-game", "Play a longer case", "examples/berlin-bureau-game/README.md"]
  ]],
  ["Use a vault", [
    ["team-decision", "Atlas returns"],
    ["obsidian", "Obsidian Desktop", "integrations/obsidian/README.md"],
    ["adoption", "Bring existing notes"],
    ["curation-workflow", "Review a vault"],
    ["integrations", "Connect sources"],
    ["agent-plugin", "Agent plugins"],
    ["multi-vault-howto", "Multiple vaults"]
  ]],
  ["Run a vault", [
    ["deployment", "Deployment and access"],
    ["operator-workflows", "Operator workflows"],
    ["erasure-protocol", "Coordinated erasure"]
  ]],
  ["Reference", [
    ["file-format", "File format"],
    ["schema-extensions", "Schema extensions"],
    ["architecture", "Architecture"],
    ["manifesto", "Manifesto"],
    ["privacy", "Privacy policy", "PRIVACY.md"],
    ["retention", "Distill and retention", "docs/PRIVACY.md"],
    ["reviewer-guide", "Contributor guide"]
  ]]
];
for (const [group, entries] of guides) {
  for (const [slug, title, file = `docs/${slug}.md`] of entries) {
    pages.set(file, { group, title, url: `docs/${slug}.html` });
  }
}

// Only the published fictional demo belongs on the site. Never discover files
// from a user's local vault, a game master's directory or a generated log.
const fileFor = slug => `${bureau}/${slug}.md`;
for (const slug of exhibits) {
  const file = fileFor(slug);
  const [, yaml, body] = read(file).match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  const meta = load(yaml);
  pages.set(file, { group: "Berlin Bureau", url: `docs/berlin/${slug}.html`, title: meta.title, yaml, body });
}

function reportMarkdown(page) {
  const links = page.body.replace(/\[\[([\w/-]+)\]\]/g, (_, target) => {
    const hits = exhibits.filter(slug => slug === target || path.basename(slug) === target);
    if (hits.length !== 1) throw Error("Missing or ambiguous case reference " + target);
    const file = fileFor(hits[0]);
    const label = pages.get(file).title.split(" — ")[0].split(":")[0];
    return `[${label}](../${hits[0]}.md)`;
  });
  return `# ${page.title}\n\n${links.replace(/^> \[!(\w+)\] /gm, (_, kind) => "> **" + kind[0].toUpperCase() + kind.slice(1) + "** · ")}`;
}

function markdown(file, page) {
  if (page.yaml) return reportMarkdown(page);
  // Two guides use this diagram. Supply its text equivalent without a browser
  // dependency on Mermaid. GitHub renders the original graph in the source.
  return read(file).replace(/\x60{3}mermaid\nflowchart TB\n +I\["Two entries disagree[\s\S]*?\x60{3}/g,
    `| Two records disagree | What a reader sees |
| --- | --- |
| Retrieve one record | A single answer can hide the conflict. |
| Combine both into a new answer | Neither source may support the result. |
| Follow an explicit supersession | The successor is current. |
| Record the unresolved tension | The reader can see both claims and review the evidence. |`);
}

const relative = (from, to) => path.relative(path.dirname(from), to);
function linkTarget(raw, file, page) {
  if (raw === "https://daftari.dev/docs/walkthroughs.html") return relative(page.url, "docs/walkthroughs.html");
  if (/^https:\/\/daftari\.dev\/berlin\.html(?:#|$)/.test(raw)) return relative(page.url, raw.slice("https://daftari.dev/".length));
  if (/^(?:[a-z]+:|\/)/i.test(raw)) return raw;
  const [name, hash] = raw.split("#");
  const fragment = hash ? "#" + hash.replace(/--+/g, "-") : "";
  if (!name) return fragment;
  const dest = path.join(path.dirname(file), name);
  if (pages.has(dest)) return relative(page.url, pages.get(dest).url) + fragment;
  if (dest === "site/berlin-bureau.zip" || dest.startsWith("site/media/")) return relative(page.url, dest.slice(5)) + fragment;
  return repo + (dest.endsWith("/") ? "/tree/main/" : "/blob/main/") + dest + (hash ? "#" + hash : "");
}

const home = read("site/index.html");
const head = home.match(/<a class="skip"[\s\S]*?<\/header>/)[0]
  .replace('href="docs/index.html"', 'aria-current="location" href="docs/index.html"');
const foot = home.match(/<footer[\s\S]*?<\/footer>/)[0];
function chrome(html, base) {
  return html.replace(/(href|src)="(?!https?:|#)([^"]+)"/g, `$1="${base}$2"`);
}
function contents(page, base) {
  const sidebar = guides.map(([group, entries]) => {
    const links = entries.map(([slug, title]) => {
      const url = "docs/" + slug + ".html";
      return `<a href="${base}${url}"${page.url === url ? ' aria-current="page"' : ""}>${esc(title)}</a>`;
    });
    return `<p class="micro">${group}</p>${links.join("")}`;
  });
  return `<nav class="volumes" aria-label="Guides">${sidebar.join("")}</nav>`;
}

function plain(s) {
  return s.replace(/<[^>]*>/g, " ").replace(/&#x[\da-f]+;|&\w+;/gi, " ").replace(/\s+/g, " ").trim();
}
const search = [];
function addSections(html, page, toc) {
  const sections = html.split(/(?=<h[123] id="[^"]+">)/).filter(s => s.trim());
  for (let i = 0; i < sections.length; ++i) {
    const section = sections[i], header = toc[i];
    if (!header) throw Error("Unexpected section in " + page.url);
    const url = page.url + (i ? "#" + header.id : "");
    search.push([url, page.title, i ? header.text : "", plain(section).toLowerCase()]);
  }
}

function movies(html, page, base) {
  html = html.replace(/<a href="([^"]*\/(helios|berlin)\.mp4)">/g, '<a href="$1" data-film="$2">');
  if (page.url !== "docs/walkthroughs.html") return html;
  // Use an ordered transcript on the site so a time and its visual description
  // fit a phone together. GitHub keeps the original three-column Markdown.
  const films = [["helios", "Your first vault"], ["berlin", "Berlin Bureau"]];
  const posters = films.map(([key, title]) =>
    `<a href="${base}media/${key}.mp4" data-film="${key}">
      <img src="${base}media/${key}.webp" width="1200" height="675" alt="">
      <span class="play">${title}<time datetime="PT46S">0:46</time></span></a>`
  ).join("");
  html = html.replace('on the <a href="walkthroughs.html">video page</a>', "below")
    .replace("</p>", `</p><div class="reels">${posters}</div>`);
  return html.split(/(?=<h2 )/).map(part => {
    if (!part.startsWith("<h2 ")) return part;
    const key = part.match(/data-film="(\w+)"/)?.[1];
    const title = films.find(film => film[0] === key)?.[1];
    if (!title) throw Error("No film associated with transcript");
    return part.replace(/<table>[\s\S]*?<\/table>/, table => {
      const rows = table.match(/<tr>[\s\S]*?<\/tr>/g).slice(1);
      const list = rows.map(row => {
        const [time, words, visual] = [...row.matchAll(/<td>([\s\S]*?)<\/td>/g)].map(cell => cell[1]);
        if (!/^\d+:[0-5]\d$/.test(time) || !words || !visual) throw Error("Bad transcript entry " + row);
        const [m, s] = time.split(":").map(Number);
        return `<li><a href="${base}media/${key}.mp4#t=${m*60 + s}" data-film="${key}"
          aria-label="Play ${title} from ${time}">${time}</a>
          <div><span class="sr">Narration. </span>${words}
          <p><strong>On screen</strong> ${visual}</p></div></li>`;
      });
      return `<ol class="scenes" aria-label="${title} transcript">${list.join("\n")}</ol>`;
    });
  }).join("");
}

// Reuse the same tension writer as the CLI seed. Fix the incident date and ZIP
// timestamp so a rebuild has no dependency on today's date or the time zone.
async function caseArchive() {
  const temp = mkdtempSync(tmpdir() + "/daftari-site-");
  try {
    const saved = await addTension(temp, { ...disagreement, date: "1971-04-15" });
    if (!saved.ok) throw saved.error;
    const files = {};
    for (const slug of exhibits) files[slug + ".md"] = strToU8(read(fileFor(slug)));
    files[".daftari/config.yaml"] = strToU8(read(bureau + "/.daftari/config.yaml"));
    files[".daftari/tensions.md"] = strToU8(read(temp + "/.daftari/tensions.md"));
    return Buffer.from(zipSync({ "berlin-bureau": files }, { mtime: new Date(2000, 0, 1) }));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
const output = new Map();
output.set("berlin-bureau.zip", await caseArchive());
for (const [file, page] of pages) {
  const base = "../".repeat(page.url.split("/").length - 1);
  const { html, toc } = renderDocBody(markdown(file, page));
  addSections(html, page, toc);
  const outline = toc.filter(h => h.depth === 2)
    .map(h => `<a href="#${h.id}">${esc(h.text)}</a>`).join("");
  let table = 0;
  const body = movies(html.replace(/<a href="([^"]+)"/g, (_, raw) =>
    `<a href="${linkTarget(raw, file, page)}"`), page, base)
    // The vault viewer only anchors h1–h3. A few documentation links target h4.
    .replace(/<h4>(.*?)<\/h4>/g, (tag, text) => {
      const id = plain(text).toLowerCase().replace(/[^\w\s-]/g, "").replace(/[\s-]+/g, "-");
      return tag.replace("<h4>", '<h4 id="' + id + '">');
    })
    .replace(/<table>[\s\S]*?<\/table>/g,
      html => '<div class="table-wrap" tabindex="0" role="region" aria-label="Table ' + (++table) + ' · ' +
        esc(plain(html.split("</thead>")[0])) + '">' + html + '</div>');
  const metadata = page.yaml ? `<details class="metadata"><summary>Inspect frontmatter</summary>
    <pre><code class="language-yaml">${esc(page.yaml)}</code></pre></details>` : "";
  const at = [...pages.keys()].indexOf(file) + 1;
  const next = [...pages.values()][at];
  const more = page.yaml ? `<a class="text-link" href="${base}berlin.html">Return to the case</a>` :
    next && !next.yaml ?
    `<a class="text-link" href="${base}${next.url}">Next · ${esc(next.title)}</a>` :
    `<a class="text-link" href="${base}docs/index.html">Browse all guides</a>`;
  const description = plain(html.match(/<p>([\s\S]*?)<\/p>/)?.[1] ?? page.title).slice(0, 184);
  const title = esc(toc[0].text);
  output.set(page.url, `<!doctype html>
<!-- Generated from ${file} with node --import tsx scripts/build-site.mjs -->
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title} · Daftari</title>
  <meta name="description" content="${esc(description)}">
  <link rel="canonical" href="https://daftari.dev/${page.url.replace(/index\.html$/, "")}">
  <meta property="og:title" content="${title} · Daftari">
  <meta property="og:image" content="https://daftari.dev/assets/${file.startsWith(bureau) ? "berlin" : "share"}.jpg">
  <link rel="icon" href="${base}assets/mark.svg" type="image/svg+xml">
  <link rel="stylesheet" href="${base}assets/site.css">
  <link rel="stylesheet" href="${base}assets/docs.css">
  <script src="${base}assets/site.js" defer></script>
</head>
<body data-guides>
${chrome(head, base)}
<main id="main" class="reading wrap">
  ${contents(page, base)}
  <article class="guide">
    <div class="crumb"><a href="${base}docs/index.html">Docs</a><span aria-hidden="true">/</span>${page.group}
      <a href="${source}${file}">View source <span aria-hidden="true">↗</span></a>
    </div>
    ${body.replace("</h1>", "</h1>" + metadata)}
    <div class="read-next">${more}<a href="#main">Back to top</a></div>
  </article>
${outline ? `  <nav class="outline" aria-label="On this page"><p class="micro">On this page</p>${outline}</nav>` : ""}
</main>
${chrome(foot, base)}
</body>
</html>
`);
}
output.set("docs/search.js", `// Generated by scripts/build-site.mjs\nwindow.daftariGuides = ${jsonForScript(search)};\n`);

// Browsers block an adjacent VTT file under file://. Derive the offline cues
// from the same caption files as the hosted player, keeping one editable source.
const seconds = time => time.split(":").reduce((sum, value) => 60 * sum + Number(value), 0);
const captions = {};
for (const film of ["helios", "berlin"]) {
  const blocks = read("site/media/" + film + ".vtt").trim().split(/\n\n+/);
  if (blocks.shift() !== "WEBVTT" || !blocks.length) throw Error("Missing captions for " + film);
  let previousEnd = 0;
  captions[film] = blocks.map(block => {
    const [time, ...lines] = block.split("\n");
    const [range, line] = time.split(" line:");
    const [start, end] = range.split(" --> ").map(seconds);
    if (!(end > start && start >= previousEnd && lines.length) ||
        (line !== undefined && !/^(?:100|[0-9]{1,2})%$/.test(line))) throw Error("Bad caption timing " + time);
    previousEnd = end;
    return [start, end, lines.join("\n"), line ? Number.parseInt(line, 10) : null];
  });
  const filmLink = `href="../media/${film}.mp4#t=`;
  const scenes = output.get("docs/walkthroughs.html").split(filmLink).slice(1).map(s => Number.parseFloat(s));
  if (!scenes.length || scenes[0] !== 0 || scenes.some((t, i) => !(t < previousEnd) || (i && t <= scenes[i-1]))) {
    throw Error("Check transcript timestamps for " + film);
  }
}
output.set("docs/captions.js", "// Generated by scripts/build-site.mjs\nwindow.daftariCaptions = " + jsonForScript(captions) + ";\n");

// Keep bad anchors and missing assets out of the publishing folder.
const html = new Map([["index.html", home], ["berlin.html", read("site/berlin.html")], ...output]);
for (const [file, body] of html) {
  if (!file.endsWith(".html")) continue;
  for (const [, raw] of body.matchAll(/ (?:href|src|poster)="([^"]+)"/g)) {
    if (/^[a-z]+:/i.test(raw)) continue;
    const [name, hash] = raw.split("#");
    const target = name ? path.join(path.dirname(file), name) : file;
    const present = html.has(target) || (!target.startsWith("docs/") && existsSync("site/" + target));
    if (!present || (hash && target.endsWith(".html") && !html.get(target)?.includes(` id="${hash}"`))) {
      console.error(`${file} → ${raw} does not resolve`);
      process.exitCode = 1;
    }
  }
}
if (process.exitCode) process.exit(process.exitCode);

// A removed page can otherwise stay publicly reachable after its guide disappears.
if (existsSync("site/docs")) {
  for (const name of readdirSync("site/docs", { recursive: true })) {
    const url = "docs/" + name.replaceAll("\\", "/");
    if (url.endsWith(".html") && !output.has(url)) {
      console.error("Unlisted page in site/docs. Check whether it should be removed:", url);
      process.exitCode = 1;
    }
  }
}

let changed = 0;
for (const [url, content] of output) {
  const file = "site/" + url;
  if (existsSync(file) && (typeof content === "string" ? read(file) === content : readFileSync(file).equals(content))) continue;
  changed++;
  if (check) {
    console.error("Needs rebuilding:", file);
    process.exitCode = 1;
  } else {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
}
console.log(`${pages.size} pages, ${search.length} sections, ${changed} ${check ? "out of date" : "updated"}`);
