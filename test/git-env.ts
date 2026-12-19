import { fileURLToPath } from "node:url";

/** For the git of a repository that a test makes and deletes. A config file, unlike `-c`, also reaches the remote's side of a push. */
export const FIXTURE_GIT_ENV = {
  GIT_CONFIG_GLOBAL: fileURLToPath(new URL("fixture.gitconfig", import.meta.url)),
  GIT_CONFIG_NOSYSTEM: "1",
};
