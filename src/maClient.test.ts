import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { MaClient, MaCommandError, MaClientOptions, MaEvent } from './maClient';
import { FakeMaServer, MemoryLogger, PartialResult, sleep, waitFor } from './testing/fakes';

let server: FakeMaServer;
let logger: MemoryLogger;
const clients: MaClient[] = [];

function createClient(options: Partial<MaClientOptions> = {}): MaClient {
    const client = new MaClient({
        url: server.url,
        token: 'good-token',
        logger,
        minReconnectDelayMs: 10,
        maxReconnectDelayMs: 40,
        fatalRetryDelayMs: 10_000,
        commandTimeoutMs: 500,
        ...options,
    });
    clients.push(client);
    return client;
}

before(async () => {
    server = new FakeMaServer();
    await server.listening();
});
beforeEach(() => {
    logger = new MemoryLogger();
    server.commands.length = 0;
    server.handlers.clear();
    server.connections = 0;
    server.schemaVersion = 65;
});
afterEach(() => {
    for (const client of clients.splice(0))
        client.stop();
    server.dropConnections();
});
after(() => server.close());

test('authenticates, then runs commands and pairs the responses', async () => {
    let connected = 0;
    const client = createClient({ onConnected: () => connected++ });
    await assert.rejects(client.command('players/all'), /not connected/);
    client.start();
    await waitFor(() => connected === 1, 'connection');
    assert.equal(client.connected, true);

    server.handle('echo', (args: Record<string, unknown>) => args.value);
    const results = await Promise.all([1, 2, 3].map((value) => client.command('echo', { value })));
    assert.deepEqual(results, [1, 2, 3]);
    assert.equal(server.commands[0].command, 'auth');
});

test('reports command errors with the error code', async () => {
    let connected = false;
    const client = createClient({ onConnected: () => connected = true });
    client.start();
    await waitFor(() => connected);
    server.handle('players/cmd/next', () => {
        throw new Error('no next item');
    });
    await assert.rejects(client.command('players/cmd/next', { player_id: 'p1' }), (error: unknown) => {
        assert.ok(error instanceof MaCommandError);
        assert.equal(error.errorCode, 11);
        assert.match(error.message, /no next item/);
        return true;
    });
});

test('concatenates partial results', async () => {
    let connected = false;
    const client = createClient({ onConnected: () => connected = true });
    client.start();
    await waitFor(() => connected);
    server.handle('music/tracks/library_items', () => new PartialResult([[1, 2], [3], []]));
    assert.deepEqual(await client.command('music/tracks/library_items'), [1, 2, 3]);
});

test('delivers events', async () => {
    const events: MaEvent[] = [];
    let connected = false;
    const client = createClient({ onConnected: () => connected = true, onEvent: (event) => events.push(event) });
    client.start();
    await waitFor(() => connected);
    server.emit('player_updated', 'p1', { player_id: 'p1' });
    await waitFor(() => events.length === 1, 'event');
    assert.deepEqual(events[0], { event: 'player_updated', object_id: 'p1', data: { player_id: 'p1' } });
});

test('a rejected token is logged once and not retried in a tight loop', async () => {
    let connected = 0;
    const client = createClient({ token: 'expired', onConnected: () => connected++ });
    client.start();
    await waitFor(() => logger.errors.length === 1, 'error log');
    await sleep(150);
    assert.equal(server.connections, 1);
    assert.equal(connected, 0);
    assert.equal(logger.errors.length, 1);
    assert.match(logger.errors[0], /rejected the access token/);
    assert.match(logger.errors[0], /one year/);
    assert.ok(!logger.errors[0].includes('expired"'), 'the token itself must not be logged');
});

test('a rejected token is retried after the long delay', async () => {
    const client = createClient({ token: 'expired', fatalRetryDelayMs: 30 });
    client.start();
    await waitFor(() => server.connections >= 3, 'retries');
    assert.equal(logger.errors.length, 1);
});

test('refuses servers with an unsupported API schema', async () => {
    server.schemaVersion = 20;
    const client = createClient();
    client.start();
    await waitFor(() => logger.errors.length === 1, 'error log');
    await sleep(50);
    assert.match(logger.errors[0], /too old/);
    assert.equal(server.sent('auth').length, 0);
    assert.equal(server.connections, 1);
});

test('reconnects after the connection is lost and fails pending commands', async () => {
    let connected = 0;
    let disconnected = 0;
    const client = createClient({ onConnected: () => connected++, onDisconnected: () => disconnected++ });
    client.start();
    await waitFor(() => connected === 1);

    server.handle('slow', () => new PartialResult([[1], [2]]));
    server.handlers.set('hang', () => {
        server.dropConnections();
        return null;
    });
    await assert.rejects(client.command('hang'), /lost/);
    await waitFor(() => connected === 2, 'reconnect');
    assert.equal(disconnected, 1);
    assert.deepEqual(await client.command('slow'), [1, 2]);
    assert.ok(logger.logs.some((line) => /restored/.test(line)));
});

test('keeps retrying with a growing delay while the server is unreachable', async () => {
    const offline = new FakeMaServer();
    await offline.listening();
    const url = offline.url;
    await offline.close();

    const client = createClient({ url, minReconnectDelayMs: 20, maxReconnectDelayMs: 80 });
    client.start();
    await sleep(200);
    assert.equal(logger.errors.length, 1, 'a persisting failure is logged once');
    assert.match(logger.errors[0], /Cannot connect/);
    client.stop();
});

test('stop() ends reconnecting', async () => {
    let connected = 0;
    const client = createClient({ onConnected: () => connected++ });
    client.start();
    await waitFor(() => connected === 1);
    client.stop();
    await sleep(60);
    assert.equal(server.connections, 1);
    assert.equal(client.connected, false);
});
