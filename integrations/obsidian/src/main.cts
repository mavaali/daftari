import { mount } from "./view.js";

// The only host surface used by the plugin. Use the installed runtime's
// Plugin and ItemView instances, with function hooks local to each leaf.
type Leaf = { setViewState(state: { type: string; active: boolean }): Promise<void> };
type App = {
  workspace: {
    getLeavesOfType(type: string): Leaf[];
    getLeaf(where: "tab"): Leaf;
    revealLeaf(leaf: Leaf): Promise<void>;
  };
  loadLocalStorage(key: string): unknown;
  saveLocalStorage(key: string, value: string | null): void;
  secretStorage?: { getSecret(key: string): string | null };
};
type View = { contentEl: HTMLElement; icon: string };
type PluginInstance = {
  onload: () => void;
  addCommand(command: { id: string; name: string; callback: () => void }): void;
  addRibbonIcon(icon: string, title: string, callback: () => void): void;
  registerView(id: string, create: (leaf: Leaf) => View): void;
};

const { Plugin, ItemView, SecretComponent, Notice } = require("obsidian") as {
  Plugin: new (app: App, manifest: unknown) => PluginInstance;
  ItemView: new (leaf: Leaf) => View;
  SecretComponent?: new (
    app: App,
    parent: HTMLElement,
  ) => {
    onChange(listener: (name: string | null) => void): unknown;
  };
  Notice: new (message: string) => unknown;
};
const type = "daftari-knowledge";
const addressKey = "daftari-last-endpoint";

// ItemView asks for its type *during construction*. Put the two required
// methods on this view's own prototype before Obsidian runs its constructor.
function knowledgeView(leaf: Leaf): View {
  return Reflect.construct(ItemView, [leaf], knowledgeView);
}
Object.setPrototypeOf(knowledgeView.prototype, ItemView.prototype);
knowledgeView.prototype.getViewType = () => type;
knowledgeView.prototype.getDisplayText = () => "Daftari";

function makeView(app: App, leaf: Leaf) {
  const view = knowledgeView(leaf);
  let close: (() => void) | undefined;
  return Object.assign(view, {
    icon: "library",
    async onOpen() {
      close?.();
      const last = app.loadLocalStorage(addressKey);
      close = mount(view.contentEl, {
        address: typeof last === "string" ? last : null,
        remember: (address) => app.saveLocalStorage(addressKey, address),
        chooseSecret:
          SecretComponent && app.secretStorage
            ? (parent) => {
                let name: string | null = null;
                new SecretComponent(app, parent).onChange((value) => {
                  name = value;
                });
                return () => (name ? (app.secretStorage?.getSecret(name) ?? "") : "");
              }
            : undefined,
      });
    },
    async onClose() {
      close?.();
      close = undefined;
    },
  });
}

function DaftariPlugin(app: App, manifest: unknown) {
  const plugin = new Plugin(app, manifest);
  plugin.onload = () => {
    plugin.registerView(type, (leaf) => makeView(app, leaf));
    const open = async () => {
      const workspace = app.workspace;
      const current = workspace.getLeavesOfType(type)[0];
      const leaf = current ?? workspace.getLeaf("tab");
      if (!current) await leaf.setViewState({ type, active: true });
      await workspace.revealLeaf(leaf);
    };
    const activate = () => {
      void open().catch(() => new Notice("Could not open Daftari."));
    };
    plugin.addRibbonIcon("library", "Open Daftari", activate);
    plugin.addCommand({ id: "open", name: "Open team vault", callback: activate });
  };
  return plugin;
}

export = DaftariPlugin;
