import { readFile } from "node:fs/promises";
import type { KeyId } from "@earendil-works/pi-tui";

export interface InputConfig {
  executable: string;
  minRows: number;
  maxRows: number;
  timeoutMs: number;
  keys: {
    submit: KeyId;
    followUp: KeyId;
    abort: KeyId;
    pasteImage: KeyId;
    historyPrevious: KeyId;
    historyNext: KeyId;
  };
}
export const defaults: InputConfig = {
  executable: "nvim",
  minRows: 4,
  maxRows: 12,
  timeoutMs: 5000,
  keys: {
    submit: "ctrl+s",
    followUp: "alt+enter",
    abort: "ctrl+alt+c",
    pasteImage: "ctrl+alt+v",
    historyPrevious: "alt+up",
    historyNext: "alt+down",
  },
};

/** Only package-local configuration is read, never the project's or user's nvim init. */
export async function loadConfig(): Promise<InputConfig> {
  let raw: unknown;
  try {
    raw = JSON.parse(
      await readFile(new URL("../config.json", import.meta.url), "utf8"),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return structuredClone(defaults);
    throw error;
  }
  return validateConfig(raw);
}

export function validateConfig(raw: unknown): InputConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error("nvim-input config must be an object");
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (
      !["executable", "minRows", "maxRows", "timeoutMs", "keys"].includes(key)
    )
      throw new Error(`Unknown nvim-input setting: ${key}`);
  }
  if (
    obj.keys !== undefined &&
    (!obj.keys || typeof obj.keys !== "object" || Array.isArray(obj.keys))
  )
    throw new Error("keys must be an object");
  const config = {
    ...defaults,
    ...obj,
    keys: { ...defaults.keys, ...(obj.keys as object) },
  } as InputConfig;
  if (typeof config.executable !== "string" || !config.executable.trim())
    throw new Error(
      "executable must be a non-empty path or command name, not shell arguments",
    );
  for (const key of ["minRows", "maxRows", "timeoutMs"] as const) {
    if (!Number.isInteger(config[key]))
      throw new Error(`${key} must be an integer`);
  }
  if (
    config.minRows < 2 ||
    config.maxRows < config.minRows ||
    config.maxRows > 30
  )
    throw new Error("Require 2 <= minRows <= maxRows <= 30");
  if (config.timeoutMs < 250 || config.timeoutMs > 30000)
    throw new Error("timeoutMs must be between 250 and 30000");
  const seen = new Set<string>();
  for (const [action, key] of Object.entries(config.keys)) {
    if (!Object.hasOwn(defaults.keys, action))
      throw new Error(`Unknown key action: ${action}`);
    if (
      typeof key !== "string" ||
      !/^(?:(?:ctrl|alt|shift|super)\+)+(?:[a-z0-9]|enter|up|down|f(?:[1-9]|1[0-2]))$/.test(
        key,
      )
    ) {
      throw new Error(
        `Invalid key for ${action}: use a modified key such as ctrl+s`,
      );
    }
    const parts = key.split("+");
    const base = parts.pop()!;
    if (new Set(parts).size !== parts.length)
      throw new Error(`Repeated modifier in nvim-input key: ${key}`);
    const normalized = parts.sort().join("+") + "+" + base;
    if (seen.has(normalized))
      throw new Error(`Duplicate nvim-input key: ${key}`);
    seen.add(normalized);
  }
  return config;
}
