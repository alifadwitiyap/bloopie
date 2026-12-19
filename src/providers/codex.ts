import { readCodexQuota } from "./codex-quota";
import { createAdapter } from "./orca-accounts";

export { readCodexQuota };
export const codex = createAdapter(
  "codex",
  "Codex",
  "codex",
  (prompt, model, extra) => [
    "exec",
    "--skip-git-repo-check",
    "--ephemeral",
    "--sandbox",
    "read-only",
    ...(model ? ["--model", model] : []),
    ...extra,
    "--",
    prompt,
  ],
  "CODEX_HOME",
);
