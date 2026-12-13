import type { SanitizedLogEntry } from '../types';

export interface LogProcessor {
    process(entry: SanitizedLogEntry): Promise<void>;
}

export class StdoutLogProcessor implements LogProcessor {
    constructor(private readonly delayMs: number) {}

    async process(entry: SanitizedLogEntry): Promise<void> {
        await new Promise(resolve => setTimeout(resolve, this.delayMs));
        console.log(JSON.stringify(entry));
    }
}
