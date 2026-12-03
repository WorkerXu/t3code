import { createSourceControlEnvironmentAtoms } from "@t3tools/client-runtime/state/source-control";

import { autoBindNewLocalProjectHindsight } from "../custom/hindsight-project/autoBind";
import { connectionAtomRuntime } from "../connection/runtime";

export const sourceControlEnvironment = createSourceControlEnvironmentAtoms(connectionAtomRuntime, {
  onProjectCreated: autoBindNewLocalProjectHindsight,
});
