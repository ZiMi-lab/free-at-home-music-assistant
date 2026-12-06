import { EventEmitter } from 'node:events';
import { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { PlayerChannel } from '../bridge';
import { Logger } from '../maClient';

/** Records every setter call as "name" or "name:argument". */
export class FakeChannel extends EventEmitter {
    readonly calls: string[] = [];
    keepAlive = false;
    playlists: string[] = [];

    constructor() {
        super();
        for (const name of ['triggerKeepAlive', 'setUnresponsive', 'setPlaying', 'setPaused', 'setTitle', 'setCoverUrl',
            'setVolume', 'setMute', 'setUnMute', 'setShuffle', 'setShuffleOff', 'setRepeat', 'setRepeatOne',
            'setRepeatOff', 'setPlaylistIndex']) {
            (this as Record<string, unknown>)[name] = async (value?: unknown) => {
                this.calls.push(value === undefined ? name : `${name}:${String(value)}`);
            };
        }
    }

    setAutoKeepAlive(value: boolean): void {
        this.keepAlive = value;
    }

    async setAllowedActions(): Promise<void> {
        this.calls.push('setAllowedActions');
    }

    async setPlaylists(playlists: string[]): Promise<void> {
        this.playlists = playlists;
        this.calls.push(`setPlaylists:${playlists.join('|')}`);
    }

    /** Returns the calls recorded so far and forgets them. */
    take(): string[] {
        return this.calls.splice(0);
    }

    /** Last recorded argument of a setter, e.g. last('setTitle'). */
    last(name: string): string | undefined {
        const call = [...this.calls].reverse().find((entry) => entry === name || entry.startsWith(`${name}:`));
        return call === undefined ? undefined : call.slice(name.length + 1);
    }

    asChannel(): PlayerChannel {
        return this as unknown as PlayerChannel;
    }
}

export class MemoryLogger implements Logger {
    readonly logs: string[] = [];
    readonly errors: string[] = [];
    log(message: string): void {
        this.logs.push(message);
    }
    error(message: string): void {
        this.errors.push(message);
    }
}

export interface ReceivedCommand {
    command: string;
    args: Record<string, unknown>;
}

type Handler = (args: Record<string, unknown>) => unknown;

/** Stand-in for the Music Assistant websocket API on a random local port. */
export class FakeMaServer {
    readonly commands: ReceivedCommand[] = [];
    readonly handlers = new Map<string, Handler>();
    token = 'good-token';
    schemaVersion = 65;
    connections = 0;
    private readonly server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    private readonly authenticated = new Set<WebSocket>();

    constructor() {
        this.server.on('connection', (socket) => {
            this.connections++;
            socket.send(JSON.stringify({ server_id: 'test', server_version: '2.10.0', schema_version: this.schemaVersion }));
            socket.on('message', (raw) => this.onMessage(socket, JSON.parse(raw.toString())));
            socket.on('close', () => this.authenticated.delete(socket));
        });
    }

    async listening(): Promise<void> {
        if (!this.server.address())
            await new Promise((resolve) => this.server.once('listening', resolve));
    }

    get url(): string {
        return `ws://127.0.0.1:${(this.server.address() as AddressInfo).port}/ws`;
    }

    /** Registers the result of a command (a value or a function of the arguments; throw to fail). */
    handle(command: string, result: unknown): void {
        this.handlers.set(command, typeof result === 'function' ? result as Handler : () => result);
    }

    emit(event: string, objectId: string, data?: unknown): void {
        for (const socket of this.authenticated)
            socket.send(JSON.stringify({ event, object_id: objectId, data }));
    }

    sent(command: string): Record<string, unknown>[] {
        return this.commands.filter((entry) => entry.command === command).map((entry) => entry.args);
    }

    dropConnections(): void {
        for (const socket of this.server.clients)
            socket.terminate();
    }

    async close(): Promise<void> {
        this.dropConnections();
        await new Promise((resolve) => this.server.close(resolve));
    }

    private onMessage(socket: WebSocket, message: { message_id: string; command: string; args?: Record<string, unknown> }): void {
        const reply = (body: Record<string, unknown>) => socket.send(JSON.stringify({ message_id: message.message_id, ...body }));
        const args = message.args ?? {};
        if (message.command === 'auth') {
            this.commands.push({ command: 'auth', args: {} });
            if (args.token !== this.token)
                return reply({ error_code: 23, details: 'Invalid or expired token' });
            this.authenticated.add(socket);
            return reply({ result: { authenticated: true }, partial: false });
        }
        if (!this.authenticated.has(socket))
            return reply({ error_code: 20, details: 'Authentication required. Please send auth command first.' });
        this.commands.push({ command: message.command, args });
        const handler = this.handlers.get(message.command);
        if (!handler)
            return reply({ result: null, partial: false });
        try {
            const result = handler(args);
            if (result instanceof PartialResult) {
                for (const chunk of result.chunks.slice(0, -1))
                    reply({ result: chunk, partial: true });
                return reply({ result: result.chunks[result.chunks.length - 1], partial: false });
            }
            reply({ result, partial: false });
        } catch (error) {
            reply({ error_code: 11, details: error instanceof Error ? error.message : String(error) });
        }
    }
}

/** Makes the fake server answer in several partial messages. */
export class PartialResult {
    constructor(readonly chunks: unknown[][]) {}
}

/** Polls until `condition` holds; fails the test after `timeoutMs`. */
export async function waitFor(condition: () => boolean, what = 'condition', timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!condition()) {
        if (Date.now() > deadline)
            throw new Error(`Timed out waiting for ${what}`);
        await sleep(5);
    }
}

export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}
