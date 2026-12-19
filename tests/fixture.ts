import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** PTY tests only: intercept ALL prompts so tests never call an AI provider. */
export default function fixture(pi: ExtensionAPI): void {
  pi.on("input", (event, ctx) => {
    appendFileSync(
      process.env.PI_NVIM_TEST_RECORD!,
      JSON.stringify(event.text) + "\n",
    );
    ctx.ui.notify("PI_NVIM_TEST_RECORDED", "info");
    for (let i = 0; i < 6; i++) {
      pi.sendMessage({
        customType: "nvim-input-test",
        content: `Transcript update ${i}: editing remains live.`,
        display: true,
      });
    }
    return { action: "handled" };
  });
}
