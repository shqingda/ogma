import type { Runtime } from "@ogma/runtime";
import type { TuiPreferences } from "@ogma/tui/preferences";
import type { EndpointCapabilities } from "@ogma/core/types";
import { isBuiltinDemo } from "@ogma/provider/settings";

/** One-shot prompts start fresh by default; the TUI passes its saved preference. */
export async function selectInitialSession(
  runtime: Runtime,
  flags: {
    session?: string;
    continue?: boolean;
    new?: boolean;
    demo?: boolean;
    provider?: string;
    model?: string;
    baseUrl?: string;
    endpointCapabilities?: EndpointCapabilities;
  },
  preferences: Pick<TuiPreferences, "resumeOnStart"> = { resumeOnStart: false },
) {
  const resume =
    !flags.new &&
    (flags.continue ?? (flags.demo ? false : preferences.resumeOnStart));
  let session = await runtime.session(flags.session, resume);
  if (flags.demo) {
    if (!isBuiltinDemo(session.modelSelection))
      throw Error(
        "This is a live-model session. Use --demo --new for an offline session.",
      );
    return session;
  }
  if (flags.provider || flags.model || flags.baseUrl) {
    const selected = runtime.defaultSelection();
    // Same-model switches preserve this session's active settings.
    session = await runtime.setModel(
      session,
      selected.provider,
      selected.model,
      undefined,
      flags.baseUrl,
      flags.endpointCapabilities,
    );
  }
  return session;
}
