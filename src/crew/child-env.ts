const SECRET_NAME = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|CREDENTIALS|PAT)$/i;

export const isSecretName = (name: string): boolean => SECRET_NAME.test(name);

/**
 * What to pass as `env` to a child so that it gets no secret. `run` and `runTirion` add their `env` to this process's
 * environment, so a secret is left out by naming it with the value undefined.
 */
export function withoutSecrets(env: NodeJS.ProcessEnv = process.env, keep: readonly string[] = []): NodeJS.ProcessEnv {
  const secrets = Object.keys(env).filter((name) => isSecretName(name) && !keep.includes(name));
  return Object.fromEntries(secrets.map((name) => [name, undefined]));
}
