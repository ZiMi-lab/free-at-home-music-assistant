export interface Config {
    /** Websocket URL of the Music Assistant server, e.g. ws://192.168.1.10:8095/ws */
    url: string;
    token: string;
    favoritesOnly: boolean;
    /** Lower-cased player names or ids that must not become free@home devices. */
    excludedPlayers: string[];
}

const DEFAULT_PORT = 8095;

function toBoolean(value: unknown, fallback: boolean): boolean {
    if (typeof value === 'boolean')
        return value;
    const text = String(value ?? '').trim().toLowerCase();
    if (['true', '1', 'yes', 'on'].includes(text))
        return true;
    if (['false', '0', 'no', 'off'].includes(text))
        return false;
    return fallback;
}

/**
 * Accepts "host", "host:port", "http(s)://host[:port][/path]" or "ws(s)://..." and returns
 * the websocket URL of the API. Without a scheme the default port 8095 is used; with a
 * scheme the URL is taken as written (so a reverse proxy on 443 works).
 */
export function toWebsocketUrl(input: string): string | undefined {
    const text = input.trim();
    if (!text)
        return undefined;
    const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
    let url: URL;
    try {
        url = new URL(hasScheme ? text : `http://${text}`);
    } catch {
        return undefined;
    }
    if (!url.hostname)
        return undefined;
    switch (url.protocol) {
        case 'http:':
        case 'ws:':
            url.protocol = 'ws:';
            break;
        case 'https:':
        case 'wss:':
            url.protocol = 'wss:';
            break;
        default:
            return undefined;
    }
    if (!hasScheme && !url.port)
        url.port = String(DEFAULT_PORT);
    const path = url.pathname.replace(/\/+$/, '');
    url.pathname = path.endsWith('/ws') ? path : `${path}/ws`;
    url.search = '';
    url.hash = '';
    return url.toString();
}

/** Keys match the parameter names in free-at-home-metadata.json. */
export function parseConfig(items: Record<string, unknown>): Config | undefined {
    const url = toWebsocketUrl(String(items.url ?? ''));
    const token = String(items.token ?? '').trim();
    if (!url || !token)
        return undefined;
    return {
        url,
        token,
        favoritesOnly: toBoolean(items.favoritesOnly, false),
        excludedPlayers: String(items.excludedPlayers ?? '')
            .split(',')
            .map((entry) => entry.trim().toLowerCase())
            .filter((entry) => entry !== ''),
    };
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config | undefined {
    return parseConfig({
        url: env.ADDON_URL,
        token: env.ADDON_TOKEN,
        favoritesOnly: env.ADDON_FAVORITES_ONLY,
        excludedPlayers: env.ADDON_EXCLUDED_PLAYERS,
    });
}
