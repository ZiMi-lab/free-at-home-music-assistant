import WebSocket from 'ws';

/**
 * Minimal client for the Music Assistant websocket API (no free@home dependency).
 *
 * Protocol (server 2.10, schema 65): the server greets with a server info message, the
 * client authenticates with the `auth` command and from then on may send commands
 * (`{message_id, command, args}`) and receives results (`{message_id, result, partial}` or
 * `{message_id, error_code, details}`) and events (`{event, object_id, data}`).
 * The connection is re-established automatically with a growing delay.
 */

/** Oldest API schema this client works with (the first one with token authentication). */
export const MIN_SCHEMA_VERSION = 28;

/** Error codes of the Music Assistant API that mean "this token will not work". */
const AUTH_ERROR_CODES = new Set([20, 21, 22, 23]);

export interface ServerInfo {
    server_version?: string;
    schema_version?: number;
    [key: string]: unknown;
}

export interface MaEvent {
    event: string;
    object_id?: string | null;
    data?: unknown;
}

export class MaCommandError extends Error {
    constructor(readonly command: string, readonly errorCode: number, details: string) {
        super(`${command} failed (error ${errorCode}): ${details}`);
        this.name = 'MaCommandError';
    }
}

export interface Logger {
    log(message: string): void;
    error(message: string): void;
}

export interface MaClientOptions {
    /** Websocket URL, e.g. ws://host:8095/ws */
    url: string;
    token: string;
    /** Called after every successful authentication (initial connect and reconnects). */
    onConnected?(info: ServerInfo): void;
    /** Called once whenever an authenticated connection is lost. */
    onDisconnected?(): void;
    onEvent?(event: MaEvent): void;
    logger?: Logger;
    /** First reconnect delay; doubles after every failed attempt up to `maxReconnectDelayMs`. */
    minReconnectDelayMs?: number;
    maxReconnectDelayMs?: number;
    /** Delay after a rejected token or an unsupported server: retrying quickly cannot help. */
    fatalRetryDelayMs?: number;
    commandTimeoutMs?: number;
    /** Time allowed for connecting, the server greeting and authentication. */
    handshakeTimeoutMs?: number;
}

interface PendingCommand {
    command: string;
    partial: unknown[];
    timer: NodeJS.Timeout;
    resolve(value: unknown): void;
    reject(error: Error): void;
}

type Problem = 'none' | 'connection' | 'auth' | 'schema' | 'setup';

export class MaClient {
    private readonly options: Required<Omit<MaClientOptions, 'onConnected' | 'onDisconnected' | 'onEvent' | 'logger'>>;
    private readonly logger: Logger;
    private socket: WebSocket | undefined;
    private reconnectTimer: NodeJS.Timeout | undefined;
    private handshakeTimer: NodeJS.Timeout | undefined;
    private stopped = true;
    private authenticated = false;
    private nextMessageId = 1;
    private reconnectDelayMs: number;
    private readonly pending = new Map<string, PendingCommand>();
    /** Last reported problem, so that a persisting failure is logged only once. */
    private problem: Problem = 'none';
    /** Set when the current attempt failed in a way a quick retry cannot fix. */
    private fatal = false;

    constructor(private readonly config: MaClientOptions) {
        this.options = {
            url: config.url,
            token: config.token,
            minReconnectDelayMs: config.minReconnectDelayMs ?? 1_000,
            maxReconnectDelayMs: config.maxReconnectDelayMs ?? 60_000,
            fatalRetryDelayMs: config.fatalRetryDelayMs ?? 5 * 60_000,
            commandTimeoutMs: config.commandTimeoutMs ?? 15_000,
            handshakeTimeoutMs: config.handshakeTimeoutMs ?? 15_000,
        };
        this.reconnectDelayMs = this.options.minReconnectDelayMs;
        this.logger = config.logger ?? {
            log: (message) => console.log(message),
            error: (message) => console.error(message),
        };
    }

    get connected(): boolean {
        return this.authenticated;
    }

    start(): void {
        if (!this.stopped)
            return;
        this.stopped = false;
        this.connect();
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.reconnectTimer);
        clearTimeout(this.handshakeTimer);
        const socket = this.socket;
        this.socket = undefined;
        if (socket) {
            socket.removeAllListeners();
            socket.on('error', () => undefined);
            socket.terminate();
        }
        this.authenticated = false;
        this.rejectPending(new Error('Music Assistant client stopped'));
    }

    /** Drops the connection; the client reconnects with the usual delay. */
    reconnect(): void {
        this.socket?.terminate();
    }

    /** Sends a command and resolves with its result (partial results are concatenated). */
    command<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
        if (!this.authenticated)
            return Promise.reject(new Error(`${command}: not connected to Music Assistant`));
        return this.send<T>(command, args);
    }

    private send<T>(command: string, args?: Record<string, unknown>): Promise<T> {
        const socket = this.socket;
        if (!socket || socket.readyState !== WebSocket.OPEN)
            return Promise.reject(new Error(`${command}: not connected to Music Assistant`));
        const messageId = String(this.nextMessageId++);
        return new Promise<T>((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(messageId);
                reject(new Error(`${command}: no response from Music Assistant`));
            }, this.options.commandTimeoutMs);
            this.pending.set(messageId, {
                command,
                partial: [],
                timer,
                resolve: resolve as (value: unknown) => void,
                reject,
            });
            socket.send(JSON.stringify({ message_id: messageId, command, args: args ?? {} }), (error) => {
                if (error && this.pending.delete(messageId)) {
                    clearTimeout(timer);
                    reject(error);
                }
            });
        });
    }

    private connect(): void {
        if (this.stopped)
            return;
        this.fatal = false;
        let socket: WebSocket;
        try {
            socket = new WebSocket(this.options.url, { handshakeTimeout: this.options.handshakeTimeoutMs });
        } catch (error) {
            this.report('connection', `Cannot connect to Music Assistant at ${this.options.url}: ${describe(error)}`);
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;
        let greeted = false;
        let lastError: unknown;

        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = setTimeout(() => {
            lastError = new Error('timeout waiting for the server greeting or authentication');
            socket.terminate();
        }, this.options.handshakeTimeoutMs);

        socket.on('message', (raw) => {
            let message: Record<string, unknown>;
            try {
                message = JSON.parse(raw.toString()) as Record<string, unknown>;
            } catch {
                return;
            }
            if (message === null || typeof message !== 'object')
                return;
            if (!greeted && 'server_version' in message) {
                greeted = true;
                this.onGreeting(socket, message as ServerInfo);
                return;
            }
            this.onMessage(message);
        });
        socket.on('error', (error) => {
            lastError = error;
        });
        socket.on('close', () => {
            if (this.socket !== socket)
                return;
            this.socket = undefined;
            clearTimeout(this.handshakeTimer);
            const wasAuthenticated = this.authenticated;
            this.authenticated = false;
            this.rejectPending(new Error('connection to Music Assistant lost'));
            if (wasAuthenticated) {
                this.report('connection', 'Connection to Music Assistant lost, reconnecting');
                this.config.onDisconnected?.();
            } else if (!this.fatal) {
                this.report('connection', `Cannot connect to Music Assistant at ${this.options.url}: ${describe(lastError ?? 'connection closed')}`);
            }
            this.scheduleReconnect();
        });
    }

    private onGreeting(socket: WebSocket, info: ServerInfo): void {
        const schema = Number(info.schema_version);
        if (!Number.isFinite(schema) || schema < MIN_SCHEMA_VERSION) {
            this.fail(socket, 'schema',
                `Music Assistant ${info.server_version ?? '?'} (API schema ${info.schema_version ?? '?'}) is too old, `
                + `this add-on needs API schema ${MIN_SCHEMA_VERSION} or newer. Update Music Assistant.`);
            return;
        }
        this.send<unknown>('auth', { token: this.options.token }).then(() => {
            if (this.socket !== socket)
                return;
            clearTimeout(this.handshakeTimer);
            this.authenticated = true;
            this.reconnectDelayMs = this.options.minReconnectDelayMs;
            if (this.problem !== 'none')
                this.logger.log('Connection to Music Assistant restored');
            else
                this.logger.log(`Connected to Music Assistant ${info.server_version ?? ''} (API schema ${schema})`);
            this.problem = 'none';
            this.config.onConnected?.(info);
        }, (error: unknown) => {
            if (this.socket !== socket)
                return;
            if (error instanceof MaCommandError && AUTH_ERROR_CODES.has(error.errorCode)) {
                this.fail(socket, 'auth',
                    `Music Assistant rejected the access token (${error.message}). The token is invalid, expired `
                    + '(long-lived tokens are valid for one year) or lacks permissions. Create a new token in '
                    + 'Music Assistant and enter it in the add-on settings.');
            } else {
                this.report('connection', `Authentication at Music Assistant failed: ${describe(error)}`);
                socket.terminate();
            }
        });
    }

    private onMessage(message: Record<string, unknown>): void {
        if (typeof message.event === 'string') {
            if (this.authenticated) {
                try {
                    this.config.onEvent?.(message as unknown as MaEvent);
                } catch (error) {
                    this.logger.error(`Handling event ${message.event} failed: ${describe(error)}`);
                }
            }
            return;
        }
        const messageId = String(message.message_id ?? '');
        const pending = this.pending.get(messageId);
        if (!pending) {
            // sent by the server before it closes a connection it cannot serve (e.g. "Setup required")
            if ('error_code' in message && !this.authenticated && this.socket) {
                this.fail(this.socket, 'setup',
                    `Music Assistant refused the connection (error ${String(message.error_code)}): ${String(message.details ?? '')}`);
            }
            return;
        }
        if ('error_code' in message) {
            this.settle(messageId, pending);
            pending.reject(new MaCommandError(pending.command, Number(message.error_code), String(message.details ?? '')));
            return;
        }
        if (message.partial === true) {
            if (Array.isArray(message.result))
                pending.partial.push(...message.result);
            return;
        }
        this.settle(messageId, pending);
        const result = pending.partial.length > 0 && Array.isArray(message.result)
            ? [...pending.partial, ...message.result]
            : message.result;
        pending.resolve(result);
    }

    private settle(messageId: string, pending: PendingCommand): void {
        clearTimeout(pending.timer);
        this.pending.delete(messageId);
    }

    /** A failure that a quick retry cannot fix: log it once and retry after a long delay. */
    private fail(socket: WebSocket, problem: Problem, message: string): void {
        this.fatal = true;
        this.report(problem, message);
        socket.terminate();
    }

    private report(problem: Problem, message: string): void {
        if (this.problem === problem)
            return;
        this.problem = problem;
        this.logger.error(message);
    }

    private scheduleReconnect(): void {
        if (this.stopped)
            return;
        let delay: number;
        if (this.fatal) {
            delay = this.options.fatalRetryDelayMs;
        } else {
            delay = this.reconnectDelayMs;
            this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, this.options.maxReconnectDelayMs);
        }
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = setTimeout(() => this.connect(), delay);
    }

    private rejectPending(error: Error): void {
        for (const [messageId, pending] of this.pending) {
            clearTimeout(pending.timer);
            this.pending.delete(messageId);
            pending.reject(error);
        }
    }
}

function describe(error: unknown): string {
    if (error instanceof Error)
        return error.message || error.name;
    return String(error);
}
