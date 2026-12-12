import request from 'supertest';
import { afterEach, expect, it, vi } from 'vitest';
import { InMemoryTokenBucketRateLimiter } from '../src/rateLimit/tokenBucketRateLimiter';
import { InMemoryBroker, type LogMessage } from '../src/logs/messaging';
import { entry, testApp } from './fixtures';

afterEach(() => {
    vi.restoreAllMocks();
});

it('serves health without a key and returns JSON for unknown routes', async () => {
    const { app } = testApp(vi.fn());
    await request(app).get('/health').expect(200, { status: 'ok' });
    await request(app).get('/').expect(404, { error: 'not found' });
});

it('rejects all bad credentials before parsing the body or consuming quota', async () => {
    const produce = vi.fn();
    const { app } = testApp(produce, new InMemoryTokenBucketRateLimiter(1, 0.1));
    for (const header of ['', 'Basic one', 'Bearer', 'Bearerone', 'Bearer unknown']) {
        const post = request(app).post('/logs/json').type('json');
        if (header) post.set('Authorization', header);
        await post.send('{').expect(401, { error: 'unauthorized' });
    }
    expect(produce).not.toHaveBeenCalled();
    await request(app).post('/logs/json').set('Authorization', 'bEaReR   one  ')
        .send([entry]).expect(202);
});

it('refills each bucket continuously and rounds Retry-After up to whole seconds', async () => {
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    const { app } = testApp(vi.fn(), new InMemoryTokenBucketRateLimiter(2, 0.5));
    const send = (key = 'one') => request(app).post('/logs/json')
        .set('Authorization', `Bearer ${key}`).send([entry]);

    await send().expect(202);
    await send().expect(202);
    await send().expect(429, { error: 'rate limit exceeded' }).expect('Retry-After', '2');
    await send('two').expect(202);
    clock.mockReturnValue(1500);
    await send().expect(429).expect('Retry-After', '1');
    clock.mockReturnValue(2000);
    await send().expect(202);
    await send().expect(429);
});

it.each([
    ['{', 400, 'Bad Request'],
    ['{}', 400, 'expected a non-empty array'],
    ['[]', 400, 'expected a non-empty array'],
    [JSON.stringify(Array(101).fill(entry)), 413, 'batch exceeds 100 entries'],
    [JSON.stringify(['a'.repeat(100 * 1024)]), 413, 'Payload Too Large'],
] as const)('rejects invalid batch %# without producing anything', async (body, status, error) => {
    const produce = vi.fn();
    const { app, validationDlq } = testApp(produce);
    await request(app).post('/logs/json').auth('one', { type: 'bearer' })
        .type('json').send(body).expect(status, { error });
    expect(produce).not.toHaveBeenCalled();
    expect(validationDlq.produce).not.toHaveBeenCalled();
});

it('preserves arbitrary metadata while sanitizing reserved fields and stripping extra top-level fields', async () => {
    const produce = vi.fn();
    const { app, validationDlq } = testApp(produce);
    const invalid = { ...entry, message: '', extra: 1 };
    const timestamp = '2024-11-01T14:00:00+02:00';
    const attributes = JSON.parse('{"__proto__":{"custom":[true,null]},"tag":1,"nested":{"host":7,"labels":["one","two"]}}');

    await request(app).post('/logs/json').auth('one', { type: 'bearer' }).send([
        { ...entry, extra: true, level: 'FaTaL', timestamp, meta: { ...attributes, host: 7, service: 'api' } },
        invalid,
        { ...entry, meta: { host: '', service: false } },
        { ...entry, timestamp: '2024-11-01T12:00Z', meta: { host: 'server', service: '' } },
    ]).expect(202, { accepted: 3, rejected: [{ index: 1, reason: 'message is required' }] });

    expect(produce.mock.calls.map(([item]) => item.entry)).toStrictEqual([
        { ...entry, level: 'fatal', timestamp, meta: { ...attributes, service: 'api' } },
        entry,
        { ...entry, timestamp: '2024-11-01T12:00Z', meta: { host: 'server' } },
    ]);
    expect(validationDlq.produce).toHaveBeenCalledExactlyOnceWith({ entry: invalid, reason: 'message is required' });
});

it('returns one reason per invalid entry and sends the originals to the DLQ, even when none pass', async () => {
    const produce = vi.fn();
    const { app, validationDlq } = testApp(produce);
    const batch = [
        null, [], {}, { ...entry, timestamp: '2024-11-01T12:00:00' },
        { ...entry, timestamp: '2024-02-31T12:00:00Z' }, { ...entry, level: 'trace' },
        { ...entry, message: 9 }, { ...entry, meta: null }, { ...entry, meta: [] },
    ];
    const timestampError = 'timestamp must be an ISO-8601 datetime with timezone';
    const reasons = [
        'entry must be an object', 'entry must be an object', timestampError,
        timestampError, timestampError, 'level must be debug, info, warn, error or fatal',
        'message is required', 'meta must be an object', 'meta must be an object',
    ];
    await request(app).post('/logs/json').auth('one', { type: 'bearer' }).send(batch).expect(202, {
        accepted: 0,
        rejected: reasons.map((reason, index) => ({ index, reason })),
    });
    expect(produce).not.toHaveBeenCalled();
    expect(validationDlq.produce.mock.calls).toEqual(batch.map((entry, i) => [{ entry, reason: reasons[i] }]));
});

it('accepts a full batch before a consumer subscribes', async () => {
    const processLog = vi.fn().mockResolvedValue(undefined);
    const broker = new InMemoryBroker<LogMessage>(1);
    const produce = vi.spyOn(broker, 'produce');
    const { app } = testApp(message => broker.produce(message));
    const respond = vi.spyOn(app.response, 'json');

    await request(app).post('/logs/json').auth('one', { type: 'bearer' })
        .send(Array(100).fill(entry)).expect(202, { accepted: 100, rejected: [] });
    expect(produce).toHaveBeenCalledTimes(100);
    expect(produce.mock.invocationCallOrder.at(-1)).toBeLessThan(respond.mock.invocationCallOrder[0]);
    expect(processLog).not.toHaveBeenCalled();
    broker.consume(processLog);
    await broker.drain();
    expect(processLog).toHaveBeenCalledTimes(100);
});

it('stops ingestion when the rate limiter fails', async () => {
    const produce = vi.fn();
    const tryConsume = vi.fn().mockRejectedValue(new Error('upstream unavailable'));
    const { app } = testApp(produce, { tryConsume });

    await request(app).post('/logs/json').set('Authorization', 'Bearer one')
        .send([entry]).expect(500, { error: 'Internal Server Error' });
    expect(tryConsume).toHaveBeenCalledWith('one');
    expect(produce).not.toHaveBeenCalled();
});
