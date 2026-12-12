import { describe, expect, it } from 'vitest';
import { validateBatch } from '../src/logs/ingestion/validation';

const entry = { timestamp: '2024-11-01T12:00:00Z', level: 'info', message: 'hello' };

it('rejects non-arrays and empty batches', () => {
    for (const body of [null, {}, []]) {
        expect(validateBatch(body)).toEqual({ success: false, error: 'invalid_batch' });
    }
});

it('accepts 100 entries and rejects a larger batch as a whole', () => {
    const batch = Array(100).fill(entry);
    expect(validateBatch(batch)).toEqual({ success: true, accepted: batch, rejected: [] });
    expect(validateBatch([...batch, null])).toEqual({ success: false, error: 'batch_too_large' });
});

it('sanitizes accepted entries and preserves rejected inputs with their original indexes', () => {
    const invalid = { ...entry, message: '', extra: true };
    expect(validateBatch([null, { ...entry, level: 'INFO', extra: true }, invalid])).toStrictEqual({
        success: true,
        accepted: [entry],
        rejected: [
            { index: 0, entry: null, reason: 'entry must be an object' },
            { index: 2, entry: invalid, reason: 'message is required' },
        ],
    });
});

function expectAccepted(input: unknown, expected: unknown) {
    expect(validateBatch([input])).toStrictEqual({
        success: true,
        accepted: [expected],
        rejected: [],
    });
}

function expectRejected(input: unknown, reason: string) {
    expect(validateBatch([input])).toStrictEqual({
        success: true,
        accepted: [],
        rejected: [{ index: 0, entry: input, reason }],
    });
}

describe('entry structure', () => {
    it('rejects an array in place of a log object', () => {
        expectRejected([], 'entry must be an object');
    });

    it('reports only the first error when several fields are missing', () => {
        expectRejected({}, 'timestamp must be an ISO-8601 datetime with timezone');
    });

    it('drops unknown top-level fields but keeps custom metadata', () => {
        expectAccepted({ ...entry, id: 1, meta: { id: 2 } }, { ...entry, meta: { id: 2 } });
    });
});

describe('timestamp', () => {
    it.each([
        '2024-11-01T12:00Z',
        '2024-11-01T12:00:00.123Z',
        '2024-11-01T14:00:00+02:00',
    ])('preserves %s without reformatting it', timestamp => {
        const input = { ...entry, timestamp };
        expectAccepted(input, input);
    });

    it.each([
        ['missing timezone', '2024-11-01T12:00:00'],
        ['impossible date', '2024-02-31T12:00:00Z'],
        ['date without a time', '2024-11-01'],
    ])('rejects invalid timestamps (%s)', (_, timestamp) => {
        expectRejected({ ...entry, timestamp }, 'timestamp must be an ISO-8601 datetime with timezone');
    });
});

describe('level', () => {
    it.each([
        ['DEBUG', 'debug'],
        ['info', 'info'],
        ['Warn', 'warn'],
        ['ERROR', 'error'],
        ['FaTaL', 'fatal'],
    ])('normalizes %s to %s', (input, expected) => {
        expectAccepted({ ...entry, level: input }, { ...entry, level: expected });
    });

    it.each(['trace', 'warning', ' info ', 1, undefined])('rejects %j', level => {
        expectRejected({ ...entry, level }, 'level must be debug, info, warn, error or fatal');
    });
});

describe('message', () => {
    it.each([undefined, null, '', 42])('rejects %j', message => {
        expectRejected({ ...entry, message }, 'message is required');
    });

    it('preserves whitespace, including whitespace-only messages', () => {
        const input = { ...entry, message: '  ' };
        expectAccepted(input, input);
    });
});

describe('metadata', () => {
    it.each([{ meta: null }, { meta: [] }, { meta: 'text' }])('rejects $meta', ({ meta }) => {
        expectRejected({ ...entry, meta }, 'meta must be an object');
    });

    it('keeps non-empty host and service strings', () => {
        const input = { ...entry, meta: { host: 'server-1', service: 'api' } };
        expectAccepted(input, input);
    });

    it('removes invalid host and service values only at the top level of metadata', () => {
        const custom = { nested: { host: 7, service: false }, labels: ['api', null] };
        expectAccepted(
            { ...entry, meta: { host: 7, service: '', ...custom } },
            { ...entry, meta: custom },
        );
    });

    it('omits metadata when no fields remain after sanitization', () => {
        expectAccepted({ ...entry, meta: { host: '', service: false } }, entry);
        expectAccepted({ ...entry, meta: {} }, entry);
    });
});
