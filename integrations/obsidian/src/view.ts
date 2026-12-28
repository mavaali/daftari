import { connect, endpoint, type Session } from "./client.js";
import { brand, button, el, errorText, field, icon, status, submitButton } from "./dom.js";
import { showWorkspace } from "./workspace.js";

type Host = {
  address: string | null;
  remember: (address: string | null) => void;
  chooseSecret?: (parent: HTMLElement) => () => string;
};

export function mount(root: HTMLElement, host: Host) {
  const desk = el(root, "div", "daftari-desk");
  let lifetime: AbortController;
  function login() {
    lifetime = new AbortController();
    const signal = lifetime.signal;
    desk.replaceChildren();
    const screen = el(desk, "div", "df-login");
    const form = el(screen, "form", "df-connect");
    brand(form);
    el(form, "h2", "", "Connect to your team’s vault");
    el(form, "p", "df-subtitle", "Check a decision, trace its sources and share a different view.");
    const address = el(field(form, "Server endpoint"), "input");
    address.type = "url";
    address.required = true;
    address.spellcheck = false;
    address.value = host.address ?? "http://127.0.0.1:8787/mcp";
    address.placeholder = "https://knowledge.example.com/mcp";
    const tokenField = field(form, "Personal token");
    const token = el(tokenField, "input");
    token.type = "password";
    token.required = true;
    token.autocomplete = "off";
    token.spellcheck = false;
    token.placeholder = "Used for this session only";
    let readSecret: (() => string) | undefined;
    if (host.chooseSecret) {
      const box = el(form, "div", "df-secret");
      const picker = el(box, "div", "df-secret-picker");
      picker.hidden = true;
      const toggle = button(
        box,
        "Use an Obsidian secret",
        () => {
          if (readSecret) {
            readSecret = undefined;
            picker.replaceChildren();
          } else {
            token.value = "";
            readSecret = host.chooseSecret?.(picker);
          }
          tokenField.hidden = !!readSecret;
          token.disabled = !!readSecret;
          picker.hidden = !readSecret;
          toggle.textContent = readSecret ? "Paste a token instead" : "Use an Obsidian secret";
        },
        "df-link",
      );
    }
    const option = el(form, "label", "df-check");
    const remember = el(option, "input");
    remember.type = "checkbox";
    remember.checked = !!host.address;
    el(option, "span", "", "Remember only the address on this device");
    const message = status(form);
    const submit = submitButton(form, "Connect");
    const note = el(form, "div", "df-privacy");
    icon(note, "lock-keyhole");
    el(note, "span", "", "Use a server you trust. This tab never syncs your local notes.");
    form.onsubmit = async (event) => {
      event.preventDefault();
      if (submit.disabled) return;
      const controls = form.querySelectorAll("button,input");
      const addressText = address.value;
      let session: Session;
      let url: string;
      try {
        url = endpoint(addressText);
        const secret = readSecret ? readSecret() : token.value;
        token.value = "";
        message("Connecting…");
        for (const control of controls) control.setAttribute("disabled", "");
        session = await connect(url, secret, signal);
      } catch (error) {
        if (signal.aborted) return;
        for (const control of controls) control.removeAttribute("disabled");
        token.disabled = !!readSecret;
        message(errorText(error), true);
        return;
      }
      if (signal.aborted) return;
      host.address = remember.checked ? url : null;
      try {
        host.remember(host.address);
      } catch {
        /* Session works without local storage. */
      }
      desk.replaceChildren();
      showWorkspace(desk, session, url, signal, () => {
        lifetime.abort();
        login();
      });
    };
    (host.address ? token : address).focus();
  }
  login();
  return () => {
    lifetime.abort();
    desk.remove();
  };
}
