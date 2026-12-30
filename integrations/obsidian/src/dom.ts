// Use the leaf's document, including in pop-out windows. All remote
// strings are inert text. Never interpret a note as HTML, a link or an embed.
export function el<K extends keyof HTMLElementTagNameMap>(
  parent: HTMLElement,
  tag: K,
  className = "",
  value?: string,
): HTMLElementTagNameMap[K] {
  const child = parent.ownerDocument.createElement(tag);
  if (className) child.className = className;
  if (value !== undefined) child.textContent = value;
  parent.append(child);
  return child;
}

export function button(parent: HTMLElement, label: string, click: () => void, cls = "") {
  const node = el(parent, "button", cls, label);
  node.type = "button";
  node.onclick = click;
  return node;
}

export function submitButton(parent: HTMLElement, label: string) {
  const node = el(parent, "button", "mod-cta", label);
  node.type = "submit";
  return node;
}

export function field(parent: HTMLElement, label: string) {
  const box = el(parent, "label", "df-field");
  el(box, "span", "df-label", label);
  return box;
}

export function status(parent: HTMLElement) {
  const message = el(parent, "div", "df-message");
  message.setAttribute("role", "status");
  message.setAttribute("aria-live", "polite");
  return (value = "", failure = false) => {
    message.textContent = value;
    message.classList.toggle("df-error", failure);
  };
}

export function errorText(error: unknown) {
  return error instanceof Error ? error.message : "Could not complete the request.";
}

export function icon(parent: HTMLElement, name: string) {
  const box = el(parent, "span", "df-icon");
  box.setAttribute("aria-hidden", "true");
  const { setIcon } = require("obsidian") as { setIcon: (el: HTMLElement, name: string) => void };
  setIcon(box, name);
  return box;
}

export function brand(parent: HTMLElement) {
  const label = el(parent, "div", "df-brand");
  icon(label, "library");
  el(label, "strong", "", "Daftari");
}
