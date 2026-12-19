import {
  CustomEditor,
  type KeybindingsManager,
} from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  matchesKey,
  renderFakeCursor,
  truncateToWidth,
  visibleWidth,
  type AutocompleteProvider,
  type AutocompleteSuggestions,
  type EditorTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { type InputConfig } from "./config.ts";
import { NvimEngine, type Snapshot } from "./engine.ts";
import { GridModel, renderFrame, safeText } from "./grid.ts";
import { InputDecoder } from "./input.ts";
import { asError } from "./rpc.ts";
import {
  OperationQueue,
  MAX_INPUT_BYTES,
  MAX_QUEUED_OPERATIONS,
  linesBytes,
} from "./queue.ts";
import { Draft, byteToUtf16, utf16ToByte } from "./text.ts";
import { PromptHistory } from "./history.ts";

interface Completion {
  snapshot: Snapshot;
  suggestions: AutocompleteSuggestions;
  index: number;
  revision: number;
}

/** Pi-facing editor. Native editing state lives exclusively in Neovim. */
export class NvimInputEditor extends CustomEditor {
  readonly engine: NvimEngine;
  private readonly grid = new GridModel();
  private readonly decoder = new InputDecoder();
  private readonly started: Promise<void>;
  private readonly draft = new Draft();
  private readonly operations = new OperationQueue();
  private disposed = false;
  private replacements = 0;
  private inputRevision = 0;
  private exclusive = 0;
  private deferredInput: string[] = [];
  private deferredBytes = 0;
  private submitOverride?: string;
  private dispatchingSubmission = false;
  private readonly promptHistory = new PromptHistory();
  private provider?: AutocompleteProvider;
  private completion?: Completion;
  private completionAbort?: AbortController;
  private visibleCompletions = 5;
  private targetSize = "";
  private resizePending = false;
  private cache?: { key: string; lines: string[] };

  constructor(
    tui: TUI,
    theme: EditorTheme,
    private readonly bindings: KeybindingsManager,
    private readonly config: InputConfig,
    cwd: string,
    private readonly notify: (message: string) => void,
    private readonly fallback: (editor: NvimInputEditor, error: Error) => void,
    private readonly abort?: () => void,
  ) {
    super(tui, theme, bindings);
    this.engine = new NvimEngine(cwd, config.executable, config.timeoutMs);
    this.engine.onChange = () => {
      if (
        !this.replacements &&
        this.draft.set(this.engine.text, this.engine.lines)
      ) {
        this.onChange?.(this.getText());
        this.refresh();
      }
    };
    this.engine.onRedraw = (events) => {
      if (this.grid.apply(events)) {
        this.invalidate();
        this.tui.requestRender();
      }
    };
    this.engine.onSubmit = (text, followUp) => {
      if (this.disposed) return;
      this.draft.set(this.engine.text, this.engine.lines);
      this.addToHistory(text);
      this.dispatchingSubmission = true;
      try {
        if (followUp) {
          this.submitOverride = text;
          const handler = this.actionHandlers.get("app.message.followUp");
          if (handler) handler();
          else this.onSubmit?.(text);
        } else this.onSubmit?.(text);
      } finally {
        this.submitOverride = undefined;
        this.dispatchingSubmission = false;
      }
    };
    this.engine.onAbort = () => this.abortAgent();
    this.engine.onFailure = (error) => {
      if (!this.disposed) this.fallback(this, error);
    };
    this.started = this.engine.start();
    void this.started
      .then(() => {
        if (!this.disposed) {
          this.invalidate();
          this.tui.requestRender();
        }
      })
      .catch((error: unknown) => {
        if (!this.disposed) this.fallback(this, asError(error));
      });
  }

  override getText(): string {
    return this.submitOverride ?? this.draft.text;
  }
  override getExpandedText(): string {
    return this.getText();
  }
  override getLines(): string[] {
    return this.submitOverride === undefined
      ? this.draft.lines()
      : this.submitOverride.split("\n");
  }
  override getCursor(): { line: number; col: number } {
    const row = this.engine.cursor[0] - 1;
    const line =
      this.submitOverride === undefined
        ? this.draft.line(row)
        : (this.getLines()[row] ?? "");
    const col = byteToUtf16(line, this.engine.cursor[1]);
    return { line: row, col };
  }

  override setText(text: string): void {
    if (this.disposed) return;
    // Native submit already cleared atomically. Do not enqueue a redundant Pi
    // clear behind input for the next prompt (including :PiSend typeahead).
    if (this.dispatchingSubmission && text === "") return;
    const replacement = text.replace(/\r\n?/g, "\n");
    this.run(
      () => this.engine.replace(replacement),
      Buffer.byteLength(replacement),
      () => {
        this.cancelCompletion();
        this.inputRevision++;
        this.draft.set(replacement);
        this.replacements++;
        this.onChange?.(replacement);
        this.refresh();
      },
      () => {
        this.replacements--;
        if (
          !this.replacements &&
          !this.disposed &&
          this.draft.set(this.engine.text, this.engine.lines)
        ) {
          this.onChange?.(this.getText());
          this.refresh();
        }
      },
    );
  }

  override insertTextAtCursor(text: string): void {
    this.cancelCompletion();
    this.inputRevision++;
    this.runExclusive(() => this.engine.paste(text), Buffer.byteLength(text));
  }

  override setAutocompleteProvider(provider: AutocompleteProvider): void {
    this.cancelCompletion();
    this.provider = provider;
  }
  override setAutocompleteMaxVisible(count: number): void {
    this.visibleCompletions = Number.isFinite(count)
      ? Math.max(1, Math.min(8, Math.floor(count)))
      : 5;
    this.refresh();
  }
  override isShowingAutocomplete(): boolean {
    return this.completion !== undefined;
  }
  override get capturesViewportInput(): boolean {
    return this.completion !== undefined;
  }
  override invalidate(): void {
    this.cache = undefined;
  }
  override handleMouse(_event: TuiMouseEvent): TuiMouseEventResult | undefined {
    return undefined;
  }

  override addToHistory(text: string): void {
    this.promptHistory.add(text);
  }

  override handleInput(data: string): void {
    if (this.disposed) return;
    if (!this.decoder.pasting && matchesKey(data, this.config.keys.abort)) {
      this.abortAgent();
      return;
    }
    if (this.exclusive) {
      const bytes = Buffer.byteLength(data);
      if (
        this.deferredBytes + bytes > MAX_INPUT_BYTES ||
        this.deferredInput.length >= MAX_QUEUED_OPERATIONS
      ) {
        this.notify(
          "Input queue limit reached; wait for the pending editor action",
        );
        return;
      }
      this.deferredBytes += bytes;
      this.deferredInput.push(data);
      return;
    }
    try {
      if (!this.decoder.pasting && this.handleAction(data)) return;
      this.inputRevision++;
      this.cancelCompletion();
      for (const input of this.decoder.decode(data)) {
        if (input.kind === "keys")
          this.run(
            () => this.engine.input(input.keys),
            Buffer.byteLength(input.keys),
          );
        else
          this.runExclusive(
            () => this.engine.paste(input.text),
            Buffer.byteLength(input.text),
          );
      }
    } catch (error) {
      this.notify(asError(error).message);
    }
  }

  private handleAction(data: string): boolean {
    const keys = this.config.keys;
    if (this.completion) {
      if (matchesKey(data, "escape")) {
        this.cancelCompletion();
        return true;
      }
      if (
        matchesKey(data, "tab") ||
        matchesKey(data, "down") ||
        matchesKey(data, "ctrl+n")
      ) {
        this.completion.index =
          (this.completion.index + 1) %
          this.completion.suggestions.items.length;
        this.refresh();
        return true;
      }
      if (
        matchesKey(data, "shift+tab") ||
        matchesKey(data, "up") ||
        matchesKey(data, "ctrl+p")
      ) {
        this.completion.index =
          (this.completion.index -
            1 +
            this.completion.suggestions.items.length) %
          this.completion.suggestions.items.length;
        this.refresh();
        return true;
      }
      if (matchesKey(data, "enter")) {
        this.applyCompletion();
        return true;
      }
    }
    if (matchesKey(data, keys.submit) || matchesKey(data, keys.followUp)) {
      this.cancelCompletion();
      this.runExclusive(() =>
        this.engine.submit(matchesKey(data, keys.followUp)),
      );
      return true;
    }
    if (matchesKey(data, keys.abort)) {
      this.abortAgent();
      return true;
    }
    if (matchesKey(data, keys.pasteImage)) {
      this.runExclusive(async () => {
        await this.engine.snapshot();
        await this.onPasteImage?.();
      });
      return true;
    }
    if (
      matchesKey(data, keys.historyPrevious) ||
      matchesKey(data, keys.historyNext)
    ) {
      const previous = matchesKey(data, keys.historyPrevious);
      this.runExclusive(async () => {
        await this.engine.snapshot();
        this.browseHistory(previous);
      });
      return true;
    }
    if (
      matchesKey(data, "tab") &&
      this.provider &&
      this.grid.frame.mode.startsWith("insert")
    ) {
      this.requestCompletion();
      return true;
    }
    // Reserve all remaining Vim editing controls. Only explicitly selected Pi
    // actions are delegated; calling super.handleInput would edit a second buffer.
    for (const action of [
      "app.model.select",
      "app.model.cycleForward",
      "app.model.cycleBackward",
      "app.thinking.cycle",
      "app.thinking.toggle",
      "app.tools.expand",
      "app.editor.external",
      "app.message.copy",
      "app.message.dequeue",
      "app.suspend",
      "app.session.new",
      "app.session.tree",
      "app.session.fork",
      "app.session.resume",
    ] as const) {
      if (this.bindings.matches(data, action)) {
        this.cancelCompletion();
        this.runExclusive(async () => {
          await this.engine.snapshot();
          await this.actionHandlers.get(action)?.();
        });
        return true;
      }
    }
    if (this.onExtensionShortcut?.(data)) return true;
    return false;
  }

  private abortAgent(): void {
    if (this.abort) {
      this.abort();
      return;
    }
    const handler = this.onEscape ?? this.actionHandlers.get("app.interrupt");
    handler?.();
  }

  private browseHistory(previous: boolean): void {
    const text = this.promptHistory.browse(previous, this.getText());
    if (text !== undefined) this.setText(text);
  }

  private requestCompletion(): void {
    this.cancelCompletion();
    const provider = this.provider;
    if (!provider) return;
    const controller = new AbortController();
    this.completionAbort = controller;
    const revision = this.inputRevision;
    this.runExclusive(async () => {
      const snapshot = await this.engine.snapshot();
      if (controller.signal.aborted || this.disposed) return;
      const row = snapshot.cursor[0] - 1;
      const col = byteToUtf16(snapshot.lines[row] ?? "", snapshot.cursor[1]);
      // Do not block normal editing on a slow completion provider.
      void provider
        .getSuggestions(snapshot.lines, row, col, {
          signal: controller.signal,
          force: true,
        })
        .then((suggestions) => {
          if (
            this.disposed ||
            controller.signal.aborted ||
            revision !== this.inputRevision
          )
            return;
          if (!suggestions?.items.length) {
            this.run(() => this.engine.input("<Tab>"), 5);
            return;
          }
          this.completion = { snapshot, suggestions, index: 0, revision };
          this.refresh();
        })
        .catch((error: unknown) => {
          if (!controller.signal.aborted && !this.disposed)
            this.notify(`Completion: ${asError(error).message}`);
        });
    });
  }

  private applyCompletion(): void {
    const completion = this.completion;
    if (
      !completion ||
      !this.provider ||
      completion.revision !== this.inputRevision
    )
      return;
    const { snapshot, suggestions, index } = completion;
    const row = snapshot.cursor[0] - 1;
    const col = byteToUtf16(snapshot.lines[row] ?? "", snapshot.cursor[1]);
    const result = this.provider.applyCompletion(
      snapshot.lines,
      row,
      col,
      suggestions.items[index]!,
      suggestions.prefix,
    );
    const byteCol = utf16ToByte(
      result.lines[result.cursorLine] ?? "",
      result.cursorCol,
    );
    this.cancelCompletion();
    this.inputRevision++;
    this.runExclusive(
      () => this.engine.apply(result.lines, [result.cursorLine + 1, byteCol]),
      linesBytes(result.lines),
    );
  }

  private cancelCompletion(): void {
    this.completionAbort?.abort();
    this.completionAbort = undefined;
    if (this.completion) {
      this.completion = undefined;
      this.refresh();
    }
  }

  private refresh(): void {
    this.invalidate();
    this.tui.requestRender();
  }

  private run(
    operation: () => Promise<unknown>,
    bytes = 0,
    onAdmit?: () => void,
    onSettled?: () => void,
  ): void {
    if (this.disposed) return;
    void this.operations
      .enqueue(
        async () => {
          try {
            await this.started;
            if (!this.disposed) return await operation();
          } finally {
            onSettled?.();
          }
        },
        bytes,
        onAdmit,
      )
      .catch((error: unknown) => {
        if (!this.disposed) this.notify(asError(error).message);
      });
  }

  private runExclusive(operation: () => Promise<unknown>, bytes = 0): void {
    this.run(
      operation,
      bytes,
      () => {
        this.exclusive++;
      },
      () => {
        if (--this.exclusive || this.disposed) return;
        const pending = this.deferredInput;
        this.deferredInput = [];
        this.deferredBytes = 0;
        for (const data of pending) this.handleInput(data);
      },
    );
  }

  override render(width: number): string[] {
    if (width <= 0) return [];
    const terminalRows = this.tui.terminal.rows || 24;
    const height = Math.max(
      2,
      Math.min(
        this.config.maxRows,
        Math.max(this.config.minRows, this.draft.lineCount + 1),
        Math.max(2, Math.floor(terminalRows / 2) - 2),
      ),
    );
    const innerWidth = Math.max(1, Math.min(1000, width - 2));
    const size = `${innerWidth}:${height}`;
    if (this.targetSize !== size) {
      this.targetSize = size;
      if (!this.resizePending) {
        this.resizePending = true;
        this.run(async () => {
          this.resizePending = false;
          const [columns, rows] = this.targetSize.split(":").map(Number);
          await this.engine.resize(columns!, rows!);
        });
      }
    }
    const key = `${this.grid.revision}:${width}:${height}:${this.focused}:${this.engine.ready}:${this.completion?.index ?? -1}`;
    if (this.cache?.key === key) return this.cache.lines;
    const border = this.borderColor;
    const frame = this.grid.frame;
    const label = this.engine.ready
      ? ` ${frame.mode.toUpperCase()} `
      : " STARTING NEOVIM ";
    const rule = (text: string, top: boolean): string => {
      if (width < 2) return border("─");
      const label = truncateToWidth(text, Math.max(0, width - 2), "");
      return border(
        `${top ? "╭" : "╰"}${label}${"─".repeat(Math.max(0, width - 2 - visibleWidth(label)))}${top ? "╮" : "╯"}`,
      );
    };
    const body = renderFrame(
      frame,
      innerWidth,
      height,
      this.focused && this.engine.ready,
      CURSOR_MARKER,
      renderFakeCursor,
    );
    const lines = [
      rule(label, true),
      ...body.map((row) =>
        truncateToWidth(border("│") + row + border("│"), width, ""),
      ),
      rule(
        ` ${this.config.keys.submit} send · ${this.config.keys.followUp} follow-up · ${this.config.keys.abort} abort `,
        false,
      ),
    ];
    if (this.completion) {
      const { suggestions, index } = this.completion;
      const first = Math.max(0, index - this.visibleCompletions + 1);
      for (const [offset, item] of suggestions.items
        .slice(first, first + this.visibleCompletions)
        .entries()) {
        const text = `${first + offset === index ? "›" : " "} ${safeText(item.label)}${item.description ? " — " + safeText(item.description) : ""}`;
        lines.push(truncateToWidth(border(text), width, ""));
      }
    }
    this.cache = { key, lines };
    return lines;
  }

  get status(): string {
    return `Neovim ${this.engine.version || "starting"} · ${this.grid.frame.mode} · PID ${this.engine.rpc.pid ?? "none"}`;
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.operations.close();
    this.completionAbort?.abort();
    this.deferredInput = [];
    this.deferredBytes = 0;
    await this.engine.close();
  }
}
