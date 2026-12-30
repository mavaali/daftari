import type { DocumentView, Draft, Session } from "./client.js";
import { showDocument } from "./document.js";
import { brand, button, el, errorText, icon, status, submitButton } from "./dom.js";
import { compose } from "./position.js";
import { resultCautions } from "./standing.js";

type Hit = Awaited<ReturnType<Session["search"]>>[number];
type Result = { hit: Hit; node: HTMLButtonElement };

function resultRow({ node: row, hit }: Result, doc?: DocumentView) {
  row.replaceChildren();
  const meta = el(row, "span", "df-hit-meta");
  el(meta, "span", "df-state", doc?.status ?? hit.status);
  for (const label of resultCautions(hit, doc)) el(meta, "span", "df-caution", label);
  el(row, "strong", "", (doc?.title ?? hit.title) || hit.path);
  el(row, "span", "df-path", hit.path);
  const snippet = doc ? doc.content.trim().slice(0, 200) : hit.snippet;
  if (snippet) el(row, "span", "df-snippet", snippet);
}

export function showWorkspace(
  desk: HTMLElement,
  session: Session,
  url: string,
  signal: AbortSignal,
  disconnect: () => void,
) {
  const shell = el(desk, "div", "df-shell");
  const bar = el(shell, "div", "df-bar");
  brand(bar);
  const remote = el(bar, "span", "df-server", new URL(url).host);
  remote.title = url;
  button(bar, "Disconnect", disconnect, "df-link");
  const form = el(shell, "form", "df-search");
  const line = el(form, "div", "df-input");
  icon(line, "search");
  const input = el(line, "input");
  input.type = "search";
  input.placeholder = "Search team knowledge";
  input.setAttribute("aria-label", input.placeholder);
  input.required = true;
  input.autocomplete = "off";
  submitButton(form, "Search");
  const grid = el(shell, "div", "df-grid");
  const sidebar = el(grid, "aside", "df-results");
  const resultsStatus = status(sidebar);
  const list = el(sidebar, "div", "df-result-list");
  const detail = el(grid, "article", "df-document");
  detail.tabIndex = -1;
  const navigation: string[] = [];
  const drafts = new Map<string, Draft>();
  let rows: Result[] = [];
  let request = 0;
  let selected = "";

  function clearDetail() {
    selected = "";
    for (const row of rows) row.node.removeAttribute("aria-current");
    grid.classList.remove("df-has-doc");
    detail.replaceChildren();
  }
  function back() {
    const prev = navigation.pop();
    if (prev) {
      void open(prev);
      return;
    }
    const last = rows.find((row) => row.hit.path === selected);
    request++;
    clearDetail();
    (last?.node ?? input).focus();
  }
  function follow(path: string) {
    if (selected && path !== selected) navigation.push(selected);
    void open(path);
  }
  function write(doc: DocumentView) {
    sidebar.inert = true;
    form.inert = true;
    detail.replaceChildren();
    detail.scrollTop = 0;
    compose(detail, session, doc, signal, drafts.get(doc.path), (notice, refresh, draft) => {
      if (draft) drafts.set(doc.path, draft);
      else drafts.delete(doc.path);
      sidebar.inert = false;
      form.inert = false;
      if (refresh) void open(doc.path, notice);
      else display(doc, notice);
    });
  }
  function display(doc: DocumentView, notice?: string) {
    detail.replaceChildren();
    detail.scrollTop = 0;
    const row = rows.find((r) => r.hit.path === doc.path);
    if (row) resultRow(row, doc);
    const hit = row?.hit;
    showDocument(
      detail,
      doc,
      {
        back,
        follow,
        refresh: () => void open(doc.path),
        add: session.canAssert ? () => write(doc) : null,
        resume: drafts.has(doc.path),
        current: hit?.currentSource?.kind === "resolved" ? hit.currentSource : null,
        hasParent: navigation.length > 0,
      },
      notice,
    );
    detail.focus({ preventScroll: true });
  }
  async function open(path: string, notice?: string) {
    const id = ++request;
    selected = path;
    for (const row of rows) {
      if (path === row.hit.path) row.node.setAttribute("aria-current", "true");
      else row.node.removeAttribute("aria-current");
    }
    grid.classList.add("df-has-doc");
    detail.replaceChildren();
    const progress = status(detail);
    progress(notice || "Loading document…");
    try {
      const doc = await session.read(path, () => id === request);
      if (!signal.aborted && id === request) display(doc, notice);
    } catch (e) {
      if (signal.aborted || id !== request) return;
      detail.replaceChildren();
      if (notice) status(detail)(notice);
      status(detail)(errorText(e), true);
      button(detail, "Back", back);
    }
  }

  const welcome = el(shell, "div", "df-welcome");
  grid.hidden = true;
  icon(welcome, "book-open-check");
  el(welcome, "h2", "", "What has the team decided?");
  el(
    welcome,
    "p",
    "df-subtitle",
    "Search for a policy, project or decision. Open a document to see the evidence and who disagrees.",
  );
  form.onsubmit = async (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query || signal.aborted) return;
    const id = ++request;
    rows = [];
    navigation.length = 0;
    welcome.remove();
    grid.hidden = false;
    clearDetail();
    list.replaceChildren();
    resultsStatus("Searching…");
    try {
      const hits = await session.search(query);
      if (signal.aborted || id !== request) return;
      resultsStatus(
        hits.length
          ? hits.length + (hits.length === 1 ? " result" : " results")
          : "No matches. Try another term.",
      );
      for (const hit of hits) {
        const node = button(
          list,
          "",
          () => {
            navigation.length = 0;
            void open(hit.path);
          },
          "df-hit",
        );
        resultRow({ hit, node });
        rows.push({ hit, node });
      }
      if (rows.length) rows[0].node.focus();
    } catch (e) {
      if (!signal.aborted && id === request) resultsStatus(errorText(e), true);
    }
  };
  input.focus();
}
