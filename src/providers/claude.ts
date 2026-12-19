import { createAdapter } from "./orca-accounts";
export const claude = createAdapter(
  "claude",
  "Claude Code",
  "claude",
  (prompt, model, extra) => [
    "--tools",
    "",
    ...(model ? ["--model", model] : []),
    ...extra,
    "-p",
    prompt,
  ],
  "CLAUDE_CONFIG_DIR",
);
