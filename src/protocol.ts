export interface Snapshot {
  lines: string[];
  cursor: [number, number]; // One-based row, UTF-8 byte column.
  mode: string;
  generation: number;
}

export type Action =
  | { kind: "replace"; text: string; generation: number }
  | { kind: "paste"; text: string }
  | { kind: "snapshot" }
  | { kind: "submit"; followUp: boolean }
  | {
      kind: "apply";
      lines: string[];
      cursor: [number, number];
      generation: number;
    };

export interface Notifications {
  pi_input_lines: [
    generation: number,
    first: number,
    oldLast: number,
    lines: string[],
  ];
  pi_input_result:
    | [id: number, ok: true, snapshot: Snapshot]
    | [id: number, ok: false, error: string];
  pi_input_cursor: [generation: number, cursor: [number, number]];
  pi_input_submit: [text: string, followUp: boolean];
  pi_input_abort: [];
  pi_input_failure: [error: string];
}

const integer = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;
const strings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((line) => typeof line === "string");
const cursor = (value: unknown): value is [number, number] =>
  Array.isArray(value) &&
  value.length === 2 &&
  integer(value[0]) &&
  value[0] >= 1 &&
  integer(value[1]);

export function isSnapshot(value: unknown): value is Snapshot {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<Snapshot>;
  return (
    strings(state.lines) &&
    state.lines.length > 0 &&
    cursor(state.cursor) &&
    typeof state.mode === "string" &&
    integer(state.generation)
  );
}

/** Validate once at the process boundary, rather than trusting type assertions. */
export function notification<K extends keyof Notifications>(
  method: K,
  args: unknown[],
): Notifications[K] {
  let valid = false;
  switch (method) {
    case "pi_input_lines":
      valid =
        args.length === 4 &&
        integer(args[0]) &&
        integer(args[1]) &&
        integer(args[2]) &&
        args[2] >= args[1] &&
        strings(args[3]);
      break;
    case "pi_input_result":
      valid =
        args.length === 3 &&
        integer(args[0]) &&
        (args[1] === true
          ? isSnapshot(args[2])
          : args[1] === false && typeof args[2] === "string");
      break;
    case "pi_input_cursor":
      valid = args.length === 2 && integer(args[0]) && cursor(args[1]);
      break;
    case "pi_input_submit":
      valid =
        args.length === 2 &&
        typeof args[0] === "string" &&
        typeof args[1] === "boolean";
      break;
    case "pi_input_abort":
      valid = args.length === 0;
      break;
    case "pi_input_failure":
      valid = args.length === 1 && typeof args[0] === "string";
      break;
  }
  if (!valid) throw new Error(`Malformed Neovim notification: ${method}`);
  return args as Notifications[K];
}
