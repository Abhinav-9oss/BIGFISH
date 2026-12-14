import type { SecretName, SecretProvider } from "@bigfish/contracts";

export type EnvironmentSecretBindings = Partial<Record<SecretName, string | undefined>>;

/**
 * Worker environment adapter. Only explicitly named secret bindings are accessible;
 * this adapter never enumerates bindings or returns a secret map.
 */
export class EnvironmentSecretProvider implements SecretProvider {
  constructor(private readonly bindings: EnvironmentSecretBindings) {}

  async getSecret(name: SecretName): Promise<string | null> {
    if (!Object.hasOwn(this.bindings, name)) return null;
    const value = this.bindings[name];
    return typeof value === "string" && value.trim().length > 0 ? value : null;
  }
}
