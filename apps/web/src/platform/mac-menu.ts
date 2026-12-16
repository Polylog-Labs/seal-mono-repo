/** Extend the system menu once per window. Keep standard Edit, Window, Services and Help behavior. */
import { Menu, MenuItem, Submenu } from "@tauri-apps/api/menu";
import { emit } from "@tauri-apps/api/event";
import { navigation, type Page } from "../components/navigation";
import { en, say, t } from "../../../shared/i18n/core";

export type MacAction = Page | "lock" | "refresh";
const destinations = [
  "overview",
  "shield",
  "swap",
  "notes",
  "activity",
  "pool",
] as const;
let select: ((action: MacAction) => void) | undefined;

async function createMenu() {
  const menu = await Menu.default();
  const menus = (await menu.items()).filter((item) => item instanceof Submenu);
  // Tauri inserts File before Edit on macOS. The final three menus are
  // View, Window and Help regardless of the number of earlier menus.
  const appMenu = menus[0];
  const view = menus.at(-3);
  const help = menus.at(-1);
  if (!appMenu || !view || !help) throw new Error("Missing system menu");
  const buttons = new Map<MacAction, MenuItem>();
  async function item(id: MacAction, accelerator: string) {
    const button = await MenuItem.new({
      id: `seal-${id}`,
      text: label(id),
      accelerator: "Cmd+" + accelerator,
      action: () => select?.(id),
    });
    buttons.set(id, button);
    return button;
  }
  await appMenu.insert(
    [
      await item("settings", "Comma"),
      await item("lock", "L"),
      { item: "Separator" },
    ],
    2,
  );
  const pages = await Promise.all(
    destinations.map((page, index) => item(page, String(index + 1))),
  );
  // Rust handles these actions in the window, including when a sheet is open.
  const zoom = await Promise.all(
    [
      ["zoom-in", en("Zoom In"), "Equal"],
      ["zoom-out", en("Zoom Out"), "Minus"],
      ["actual-size", en("Actual Size"), "0"],
    ].map(async ([id, text, key]) => ({
      text,
      button: await MenuItem.new({
        id: "seal-" + id,
        text: say(text),
        accelerator: "Cmd+" + key,
      }),
    })),
  );
  // insert advances the index for each item. prepend would reverse the group.
  await view.insert(
    [
      ...pages,
      { item: "Separator" },
      await item("refresh", "R"),
      { item: "Separator" },
      ...zoom.map(({ button }) => button),
      { item: "Separator" },
    ],
    0,
  );
  const docs = await MenuItem.new({
    id: "seal-docs",
    text: t("Docs"),
    action: () =>
      window.open("https://docs.sealpool.app/", "_blank", "noreferrer"),
  });
  await help.append(docs);
  const previous = await menu.setAsAppMenu();
  await previous?.close();
  // AppKit distinguishes ⌘= (the menu shortcut) from an explicit ⌘+.
  window.addEventListener("keydown", (event) => {
    if (event.key === "+" && event.metaKey && !event.altKey && !event.ctrlKey) {
      event.preventDefault();
      void emit("seal-zoom-in");
    }
  });
  return { buttons, docs, zoom };
}

function label(id: MacAction) {
  if (id === "lock") return t("Lock account");
  if (id === "refresh") return t("Refresh");
  return say(navigation.find((item) => item.page === id)!.label);
}

let installed: ReturnType<typeof createMenu> | undefined;

/** The same handlers as the toolbar. An activity refresh never reloads the wallet. */
export async function macMenu(
  handle: (action: MacAction) => void,
  canLock: boolean,
  canRefresh: boolean,
  pages: readonly Page[],
) {
  select = handle;
  const { buttons, docs, zoom } = await (installed ??= createMenu());
  if (select !== handle) return;
  const changes = [
    docs.setText(t("Docs")),
    ...zoom.map(({ button, text }) => button.setText(say(text))),
  ];
  for (const [action, button] of buttons) {
    const enabled =
      action === "lock"
        ? canLock
        : action === "refresh"
          ? canRefresh
          : pages.includes(action);
    changes.push(button.setText(label(action)), button.setEnabled(enabled));
  }
  await Promise.all(changes);
}
