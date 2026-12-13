export interface ApiKeyStore {
    has(apiKey: string): Promise<boolean>;
}

export class InMemoryApiKeyStore implements ApiKeyStore {
    constructor(private readonly keys: ReadonlySet<string>) {}

    async has(apiKey: string): Promise<boolean> {
        return this.keys.has(apiKey);
    }
}
