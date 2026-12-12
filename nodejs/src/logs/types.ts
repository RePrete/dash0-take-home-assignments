import type { z } from 'zod';
import type { logEntrySchema } from './ingestion/validation';

export type SanitizedLogEntry = z.output<typeof logEntrySchema>;
