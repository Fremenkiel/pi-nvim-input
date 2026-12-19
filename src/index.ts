import type {
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
type EditorFactory = NonNullable<
  ReturnType<ExtensionContext["ui"]["getEditorComponent"]>
>;
import { loadConfig, type InputConfig } from "./config.ts";
import { NvimInputEditor } from "./editor.ts";
import { safeText } from "./grid.ts";
import { asError } from "./rpc.ts";

export default function nvimInput(pi: ExtensionAPI): void {
  let editor: NvimInputEditor | undefined;
  let factory: EditorFactory | undefined;
  let config: InputConfig;
  let context: ExtensionContext | undefined;
  let shuttingDown = false;

  const disable = async (ctx: ExtensionContext): Promise<void> => {
    const old = editor;
    editor = undefined;
    if (factory && ctx.ui.getEditorComponent() === factory)
      ctx.ui.setEditorComponent(undefined);
    factory = undefined;
    await old?.dispose();
  };

  const enable = (ctx: ExtensionContext): void => {
    if (ctx.mode !== "tui") return;
    if (factory && ctx.ui.getEditorComponent() === factory) return;
    if (ctx.ui.getEditorComponent()) {
      ctx.ui.notify(
        "nvim-input: another extension already owns the editor; disable it first",
        "warning",
      );
      return;
    }
    factory = (tui, theme, bindings) => {
      const created = new NvimInputEditor(
        tui,
        theme,
        bindings,
        config,
        ctx.cwd,
        (message) => {
          if (!shuttingDown)
            ctx.ui.notify(`nvim-input: ${safeText(message)}`, "warning");
        },
        (failed, error) => {
          if (editor !== failed || shuttingDown) return;
          // setEditorComponent transfers the failed editor's synchronized draft.
          void disable(ctx)
            .then(() => {
              ctx.ui.notify(
                `nvim-input stopped; standard editor restored. ${safeText(error.message)} Use /nvim-input enable to retry.`,
                "error",
              );
            })
            .catch(() => {});
        },
        () => {
          void ctx.abort();
        },
      );
      editor = created;
      return created;
    };
    ctx.ui.setEditorComponent(factory);
  };

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.mode !== "tui") return;
    context = ctx;
    shuttingDown = false;
    try {
      config = await loadConfig();
      if (process.env.PI_NVIM_INPUT_DISABLE !== "1") enable(ctx);
    } catch (error) {
      ctx.ui.notify(
        `nvim-input configuration: ${safeText(asError(error).message)}`,
        "error",
      );
    }
  });

  pi.on("session_shutdown", async () => {
    shuttingDown = true;
    // Runtime teardown owns the UI; do not invoke stale UI APIs on session replacement.
    const old = editor;
    editor = undefined;
    factory = undefined;
    context = undefined;
    await old?.dispose();
  });

  pi.registerCommand("nvim-input", {
    description: "Inline Neovim: status, enable, disable, restart, abort",
    getArgumentCompletions: (prefix) =>
      ["status", "enable", "disable", "restart", "abort"]
        .filter((value) => value.startsWith(prefix))
        .map((value) => ({ value, label: value })),
    handler: async (args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("nvim-input requires interactive TUI mode", "warning");
        return;
      }
      context = ctx;
      const command = args.trim() || "status";
      if (command === "status") {
        ctx.ui.notify(editor?.status ?? "Inline Neovim is disabled", "info");
      } else if (command === "disable") await disable(ctx);
      else if (command === "enable" || command === "restart") {
        if (command === "restart") await disable(ctx);
        config = await loadConfig();
        enable(ctx);
      } else if (command === "abort") context.abort();
      else
        ctx.ui.notify(
          "Usage: /nvim-input status|enable|disable|restart|abort",
          "warning",
        );
    },
  });
}
