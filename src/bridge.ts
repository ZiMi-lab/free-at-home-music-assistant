import { Logger, MaEvent } from './maClient';

/**
 * Bridge between Music Assistant players and free@home media player channels.
 * Independent of the SysAP library: it talks to a `PlayerChannel` (implemented by the
 * library's MediaPlayerChannel) and to an `MaApi` (implemented by MaClient).
 *
 * State is confirmed from Music Assistant, not automatically: a channel shows "playing"
 * only after Music Assistant reports it, so free@home never shows a state the speaker is
 * not in and changes made elsewhere (Music Assistant UI, other apps) are mirrored too.
 */

/**
 * Most entries (playlists and radio stations together) offered to free@home: the playlist
 * index is 8 bit and long lists are unusable in the app.
 */
export const MAX_PLAYLISTS = 50;

/** Browser/web players come and go with a browser tab and are not worth a device. */
const BROWSER_PLAYER_PREFIXES = ['ha_'];
const BROWSER_PLAYER_PROVIDERS = ['builtin_player'];
const PLAYER_TYPES = ['player', 'stereo_pair', 'group'];

export interface MaApi {
    command<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
}

/** The subset of the library's MediaPlayerChannel used by the bridge. */
export interface PlayerChannel {
    on(event: 'play' | 'pause' | 'next' | 'previous' | 'mute' | 'unMute', listener: () => void): unknown;
    on(event: 'shuffle' | 'shuffleOff' | 'repeat' | 'repeatOne' | 'repeatOff', listener: () => void): unknown;
    on(event: 'volume' | 'playlist', listener: (value: number) => void): unknown;
    removeAllListeners(): unknown;
    setAutoKeepAlive(value: boolean): void;
    triggerKeepAlive(): Promise<void>;
    setUnresponsive(): Promise<void>;
    setPlaying(): Promise<void>;
    setPaused(): Promise<void>;
    setTitle(value: string): Promise<void>;
    setCoverUrl(url: string): Promise<void>;
    setVolume(value: number): Promise<void>;
    setMute(): Promise<void>;
    setUnMute(): Promise<void>;
    setShuffle(): Promise<void>;
    setShuffleOff(): Promise<void>;
    setRepeat(): Promise<void>;
    setRepeatOne(): Promise<void>;
    setRepeatOff(): Promise<void>;
    setAllowedActions(actions: Record<string, boolean>): Promise<void>;
    setPlaylists(playlists: string[]): Promise<void>;
    setPlaylistIndex(value?: number): Promise<void>;
}

export interface MaPlayer {
    player_id: string;
    name?: string;
    provider?: string;
    type?: string;
    available?: boolean;
    enabled?: boolean;
    hide_in_ui?: boolean;
    playback_state?: string;
    /** Legacy name of `playback_state` (older API schemas). */
    state?: string;
    volume_level?: number | null;
    volume_muted?: boolean | null;
    active_source?: string | null;
    synced_to?: string | null;
    active_group?: string | null;
    current_media?: {
        title?: string | null;
        artist?: string | null;
        image_url?: string | null;
    } | null;
}

export interface MaQueue {
    queue_id: string;
    items?: number;
    shuffle_enabled?: boolean;
    repeat_mode?: string;
    current_item?: {
        name?: string;
        media_item?: { name?: string; uri?: string; artists?: { name?: string }[] } | null;
    } | null;
    /** Containers (playlist, album...) the queue is playing from. */
    sources?: { uri?: string; media_type?: string }[];
}

/** A library item offered in the free@home list: a playlist or a radio station. */
export interface MaPlaylist {
    name?: string;
    uri?: string;
    media_type?: string;
}

/** Media types offered in the free@home list, in list order. */
const LIST_MEDIA_TYPES = ['playlist', 'radio'] as const;

export interface BridgeOptions {
    api: MaApi;
    /** Creates (or re-attaches to) the free@home device with the given native id. */
    createChannel(nativeId: string, name: string): Promise<PlayerChannel>;
    favoritesOnly: boolean;
    /** Lower-cased names or ids of players to leave out. */
    excludedPlayers: string[];
    logger?: Logger;
    /**
     * After a command from free@home the bridge waits this long and then pushes the complete
     * state reported by Music Assistant again; volume reports are ignored during that time so
     * that a volume ramp (held rocker) is not pulled back by late reports.
     */
    settleMs?: number;
    /** Debounce for reloading the list after library changes. */
    playlistRefreshMs?: number;
}

interface Entry {
    playerId: string;
    nativeId: string;
    channel: PlayerChannel;
    /** Values last written to the channel; `undefined` = unknown, write on next update. */
    sent: Partial<Record<'available' | 'playing' | 'title' | 'cover' | 'volume' | 'muted' | 'shuffle' | 'repeat' | 'playlist', unknown>>;
    lastPlaylistUri?: string;
    settleTimer?: NodeJS.Timeout;
    volumeHeld: boolean;
    volumeBusy: boolean;
    volumeNext?: number;
}

/** free@home native ids may only contain [a-zA-Z0-9]. */
export function toNativeId(playerId: string): string {
    return playerId.replace(/[^a-zA-Z0-9]/g, '');
}

export function formatTitle(player: MaPlayer, queue?: MaQueue): string {
    const media = player.current_media;
    let artist = media?.artist?.trim() ?? '';
    let title = media?.title?.trim() ?? '';
    if (!title && queue?.current_item) {
        const item = queue.current_item;
        const names = (item.media_item?.artists ?? []).map((entry) => entry.name?.trim() ?? '').filter(Boolean);
        artist = names.join(', ');
        title = item.media_item?.name?.trim() ?? '';
        if (!title)
            return item.name?.trim() ?? '';
    }
    return artist && title ? `${artist} – ${title}` : title || artist;
}

export class Bridge {
    private readonly players = new Map<string, MaPlayer>();
    private readonly queues = new Map<string, MaQueue>();
    private readonly entries = new Map<string, Entry>();
    private readonly creating = new Set<string>();
    private readonly nativeIds = new Map<string, string>();
    private readonly skipped = new Set<string>();
    /** The free@home "playlist" list: library playlists followed by radio stations. */
    private playlists: { name: string; uri: string }[] = [];
    private playlistsLoaded = false;
    private playlistTimer: NodeJS.Timeout | undefined;
    private connected = false;
    private stopped = false;
    private readonly logger: Logger;
    private readonly settleMs: number;
    private readonly playlistRefreshMs: number;

    constructor(private readonly options: BridgeOptions) {
        this.logger = options.logger ?? {
            log: (message) => console.log(message),
            error: (message) => console.error(message),
        };
        this.settleMs = options.settleMs ?? 2_000;
        this.playlistRefreshMs = options.playlistRefreshMs ?? 1_000;
    }

    /** Loads the complete state; call after every (re)connect to Music Assistant. */
    async sync(): Promise<void> {
        const [players, queues] = await Promise.all([
            this.options.api.command<MaPlayer[]>('players/all', { return_unavailable: true }),
            this.options.api.command<MaQueue[]>('player_queues/all'),
        ]);
        if (this.stopped)
            return;
        this.connected = true;
        this.players.clear();
        for (const player of players ?? [])
            this.players.set(player.player_id, player);
        this.queues.clear();
        for (const queue of queues ?? [])
            this.queues.set(queue.queue_id, queue);
        await this.loadPlaylists();
        await Promise.all([...this.players.values()].map((player) => this.ensureChannel(player)));
        this.updateAll();
    }

    /** Connection to Music Assistant lost: nothing can be controlled, show the devices as unavailable. */
    setDisconnected(): void {
        this.connected = false;
        this.updateAll();
    }

    handleEvent(event: MaEvent): void {
        switch (event.event) {
            case 'player_added':
            case 'player_updated': {
                const player = event.data as MaPlayer | undefined;
                if (!player?.player_id)
                    return;
                this.players.set(player.player_id, player);
                if (this.entries.has(player.player_id))
                    this.updateAll();
                else
                    void this.ensureChannel(player).then(() => this.updateAll());
                break;
            }
            case 'player_removed':
                // the device is kept (deleting it would lose its room and links) and shown as unavailable
                if (event.object_id && this.players.delete(event.object_id))
                    this.updateAll();
                break;
            case 'queue_added':
            case 'queue_updated':
            case 'queue_items_updated': {
                const queue = event.data as MaQueue | undefined;
                if (!queue?.queue_id)
                    return;
                this.queues.set(queue.queue_id, queue);
                this.updateAll();
                break;
            }
            case 'media_item_added':
            case 'media_item_updated':
            case 'media_item_deleted': {
                // favourites have no event of their own: toggling one fires media_item_updated
                const mediaType = (event.data as MaPlaylist | undefined)?.media_type;
                const objectId = String(event.object_id ?? '');
                const listed = mediaType
                    ? (LIST_MEDIA_TYPES as readonly string[]).includes(mediaType)
                    : LIST_MEDIA_TYPES.some((type) => objectId.includes(`://${type}/`));
                if (listed)
                    this.schedulePlaylistRefresh();
                break;
            }
        }
    }

    stop(): void {
        this.stopped = true;
        clearTimeout(this.playlistTimer);
        for (const entry of this.entries.values()) {
            clearTimeout(entry.settleTimer);
            entry.channel.removeAllListeners();
            entry.channel.setAutoKeepAlive(false);
        }
        this.entries.clear();
    }

    // ---------------------------------------------------------------- players -> channels

    private isUsable(player: MaPlayer): boolean {
        if (player.enabled === false || player.hide_in_ui === true)
            return false;
        if (player.type && !PLAYER_TYPES.includes(player.type))
            return false;
        if (BROWSER_PLAYER_PREFIXES.some((prefix) => player.player_id.startsWith(prefix)))
            return false;
        if (BROWSER_PLAYER_PROVIDERS.some((provider) => (player.provider ?? '').startsWith(provider)))
            return false;
        const excluded = this.options.excludedPlayers;
        return !excluded.includes(player.player_id.toLowerCase())
            && !excluded.includes((player.name ?? '').trim().toLowerCase());
    }

    private async ensureChannel(player: MaPlayer): Promise<void> {
        const playerId = player.player_id;
        if (this.stopped || this.entries.has(playerId) || this.creating.has(playerId) || !this.isUsable(player))
            return;
        const nativeId = toNativeId(playerId);
        const owner = this.nativeIds.get(nativeId);
        if (!nativeId || (owner !== undefined && owner !== playerId)) {
            if (!this.skipped.has(playerId))
                this.logger.error(`Player "${player.name ?? playerId}" skipped: its id maps to a device id that is empty or already in use`);
            this.skipped.add(playerId);
            return;
        }
        this.nativeIds.set(nativeId, playerId);
        this.creating.add(playerId);
        try {
            const channel = await this.options.createChannel(nativeId, player.name?.trim() || playerId);
            if (this.stopped) {
                channel.removeAllListeners();
                return;
            }
            channel.setAutoKeepAlive(true);
            const entry: Entry = { playerId, nativeId, channel, sent: { available: true }, volumeHeld: false, volumeBusy: false };
            this.entries.set(playerId, entry);
            this.attach(entry);
            this.write(entry, 'allowed actions', channel.setAllowedActions({
                canSkip: true, canSkipBack: true, canRepeat: true, canRepeatOne: true, canShuffle: true, canPause: true,
            }));
            if (this.playlistsLoaded)
                this.write(entry, 'playlists', channel.setPlaylists(this.playlists.map((playlist) => playlist.name)));
            this.logger.log(`Media player "${player.name ?? playerId}" created`);
        } catch (error) {
            this.logger.error(`Creating media player "${player.name ?? playerId}" failed: ${describe(error)}`);
        } finally {
            this.creating.delete(playerId);
        }
    }

    private updateAll(): void {
        if (this.stopped)
            return;
        for (const entry of this.entries.values())
            this.update(entry);
    }

    /** Queue that holds what the player currently plays (shuffle, repeat, playlist). */
    private activeQueue(player: MaPlayer): MaQueue | undefined {
        for (const id of [player.active_source, player.synced_to, player.active_group, player.player_id]) {
            const queue = id ? this.queues.get(id) : undefined;
            if (queue)
                return queue;
        }
        return undefined;
    }

    /** Writes everything that changed since the last update to the channel. */
    private update(entry: Entry): void {
        const { channel, sent } = entry;
        const player = this.players.get(entry.playerId);
        const available = this.connected && player !== undefined && player.available !== false && this.isUsable(player);
        if (sent.available !== available) {
            sent.available = available;
            if (available) {
                channel.setAutoKeepAlive(true);
                this.write(entry, 'responsive', channel.triggerKeepAlive());
                // the SysAP may have dropped values while the device was unavailable
                entry.sent = { available: true };
            } else {
                // the periodic keep-alive would mark the device as responsive again
                channel.setAutoKeepAlive(false);
                this.write(entry, 'unresponsive', channel.setUnresponsive());
            }
        }
        if (!available || !player)
            return;
        const queue = this.activeQueue(player);
        const state = entry.sent;

        const playing = (player.playback_state ?? player.state) === 'playing';
        if (state.playing !== playing) {
            state.playing = playing;
            this.write(entry, 'play state', playing ? channel.setPlaying() : channel.setPaused());
        }
        const title = formatTitle(player, queue);
        if (state.title !== title) {
            state.title = title;
            this.write(entry, 'title', channel.setTitle(title));
        }
        const cover = player.current_media?.image_url ?? '';
        if (state.cover !== cover) {
            state.cover = cover;
            this.write(entry, 'cover', channel.setCoverUrl(cover));
        }
        if (typeof player.volume_level === 'number' && !entry.volumeHeld) {
            const volume = Math.max(0, Math.min(100, Math.round(player.volume_level)));
            if (state.volume !== volume) {
                state.volume = volume;
                this.write(entry, 'volume', channel.setVolume(volume));
            }
        }
        if (typeof player.volume_muted === 'boolean' && state.muted !== player.volume_muted) {
            state.muted = player.volume_muted;
            this.write(entry, 'mute', player.volume_muted ? channel.setMute() : channel.setUnMute());
        }
        const shuffle = queue?.shuffle_enabled === true;
        if (state.shuffle !== shuffle) {
            state.shuffle = shuffle;
            this.write(entry, 'shuffle', shuffle ? channel.setShuffle() : channel.setShuffleOff());
        }
        const repeat = queue?.repeat_mode === 'all' ? 'all' : queue?.repeat_mode === 'one' ? 'one' : 'off';
        if (state.repeat !== repeat) {
            state.repeat = repeat;
            this.write(entry, 'repeat',
                repeat === 'all' ? channel.setRepeat() : repeat === 'one' ? channel.setRepeatOne() : channel.setRepeatOff());
        }
        const playlistIndex = this.playlistIndex(queue);
        if (playlistIndex >= 0)
            entry.lastPlaylistUri = this.playlists[playlistIndex].uri;
        if (state.playlist !== playlistIndex) {
            state.playlist = playlistIndex;
            this.write(entry, 'playlist', channel.setPlaylistIndex(playlistIndex >= 0 ? playlistIndex : undefined));
        }
    }

    /** Position of what the queue plays in the list: the source playlist, or the radio station itself. */
    private playlistIndex(queue: MaQueue | undefined): number {
        if (!queue || !queue.items)
            return -1;
        const uris = (queue.sources ?? []).map((source) => source.uri);
        const current = queue.current_item?.media_item?.uri;
        if (current)
            uris.push(current);
        return this.playlists.findIndex((playlist) => uris.includes(playlist.uri));
    }

    private write(entry: Entry, what: string, result: Promise<void>): void {
        result.catch((error) => this.logger.error(`${entry.nativeId}: writing ${what} to free@home failed: ${describe(error)}`));
    }

    // ---------------------------------------------------------------- playlists and radio stations

    /**
     * Loads the list offered to free@home: playlists first, then radio stations, each sorted
     * by name. Radios go last so that adding one does not move the playlists (scenes store
     * the position). Failing to load radios leaves the playlists usable.
     */
    private async loadPlaylists(): Promise<void> {
        const args: Record<string, unknown> = { limit: 500, order_by: 'sort_name' };
        if (this.options.favoritesOnly)
            args.favorite = true;
        const [playlistItems, radioItems] = await Promise.all([
            this.options.api.command<MaPlaylist[]>('music/playlists/library_items', args),
            this.options.api.command<MaPlaylist[]>('music/radios/library_items', args).catch((error) => {
                this.logger.error(`Loading radio stations failed: ${describe(error)}`);
                return [] as MaPlaylist[];
            }),
        ]);
        if (this.stopped)
            return;
        const playlists = toListItems(playlistItems);
        const radios = toListItems(radioItems);
        const total = playlists.length + radios.length;
        if (total > MAX_PLAYLISTS)
            this.logger.log(`Music Assistant has ${playlists.length} matching playlists and ${radios.length} radio stations, only the first ${MAX_PLAYLISTS} are offered`);
        const next = [...playlists, ...radios].slice(0, MAX_PLAYLISTS);
        const changed = !this.playlistsLoaded || JSON.stringify(next) !== JSON.stringify(this.playlists);
        this.playlists = next;
        this.playlistsLoaded = true;
        if (!changed)
            return;
        const names = next.map((playlist) => playlist.name);
        for (const entry of this.entries.values()) {
            this.write(entry, 'playlists', entry.channel.setPlaylists(names));
            entry.sent.playlist = undefined;
        }
    }

    private schedulePlaylistRefresh(): void {
        clearTimeout(this.playlistTimer);
        this.playlistTimer = setTimeout(() => {
            if (!this.connected)
                return;
            this.loadPlaylists()
                .then(() => this.updateAll())
                .catch((error) => this.logger.error(`Reloading the playlist list failed: ${describe(error)}`));
        }, this.playlistRefreshMs);
    }

    // ---------------------------------------------------------------- channels -> Music Assistant

    private attach(entry: Entry): void {
        const { channel, playerId } = entry;
        const player = (command: string, args: Record<string, unknown> = {}) =>
            this.run(entry, () => this.options.api.command(`players/cmd/${command}`, { player_id: playerId, ...args }));
        const queue = (command: string, args: Record<string, unknown>) =>
            this.run(entry, () => this.options.api.command(`player_queues/${command}`, { queue_id: this.controlQueueId(playerId), ...args }));

        channel.on('play', () => this.run(entry, () => this.play(entry)));
        channel.on('pause', () => player('pause'));
        channel.on('next', () => player('next'));
        channel.on('previous', () => player('previous'));
        channel.on('mute', () => player('volume_mute', { muted: true }));
        channel.on('unMute', () => player('volume_mute', { muted: false }));
        channel.on('shuffle', () => queue('shuffle', { shuffle_enabled: true }));
        channel.on('shuffleOff', () => queue('shuffle', { shuffle_enabled: false }));
        channel.on('repeat', () => queue('repeat', { repeat_mode: 'all' }));
        channel.on('repeatOne', () => queue('repeat', { repeat_mode: 'one' }));
        channel.on('repeatOff', () => queue('repeat', { repeat_mode: 'off' }));
        channel.on('volume', (value) => this.setVolume(entry, value));
        channel.on('playlist', (index) => this.run(entry, () => this.playPlaylist(entry, index)));
    }

    /** Queue that receives shuffle/repeat changes: the one the player is listening to. */
    private controlQueueId(playerId: string): string {
        const player = this.players.get(playerId);
        return (player && this.activeQueue(player)?.queue_id) ?? playerId;
    }

    /** Queue that receives new media: the player's own, or its leader's when it is synced/grouped. */
    private mediaQueueId(playerId: string): string {
        const player = this.players.get(playerId);
        return player?.synced_to || player?.active_group || playerId;
    }

    private async play(entry: Entry): Promise<void> {
        const player = this.players.get(entry.playerId);
        const queue = player && this.activeQueue(player);
        const hasMedia = (queue?.items ?? 0) > 0 || Boolean(player?.current_media);
        if (hasMedia || this.playlists.length === 0) {
            await this.options.api.command('players/cmd/play', { player_id: entry.playerId });
            return;
        }
        // nothing to resume: start the playlist selected last, otherwise the first one
        const playlist = this.playlists.find((item) => item.uri === entry.lastPlaylistUri) ?? this.playlists[0];
        await this.startPlaylist(entry, playlist);
    }

    private async playPlaylist(entry: Entry, index: number): Promise<void> {
        const playlist = this.playlists[index];
        if (!playlist)
            throw new Error(`there is no list entry number ${index + 1}`);
        await this.startPlaylist(entry, playlist);
    }

    private async startPlaylist(entry: Entry, playlist: { name: string; uri: string }): Promise<void> {
        entry.lastPlaylistUri = playlist.uri;
        await this.options.api.command('player_queues/play_media', {
            queue_id: this.mediaQueueId(entry.playerId),
            media: playlist.uri,
            option: 'replace',
        });
    }

    /**
     * Volume changes arrive in bursts (a held rocker steps every 500 ms, sliders even faster):
     * the value is confirmed to free@home at once, because the library computes the next step
     * from it, and only the newest value is sent while a command is still in flight.
     */
    private setVolume(entry: Entry, value: number): void {
        if (!Number.isFinite(value))
            return;
        const volume = Math.max(0, Math.min(100, Math.round(value)));
        entry.volumeHeld = true;
        entry.sent.volume = volume;
        this.write(entry, 'volume', entry.channel.setVolume(volume));
        this.scheduleSettle(entry);
        entry.volumeNext = volume;
        if (entry.volumeBusy)
            return;
        entry.volumeBusy = true;
        void (async () => {
            while (entry.volumeNext !== undefined && !this.stopped) {
                const next = entry.volumeNext;
                entry.volumeNext = undefined;
                try {
                    await this.options.api.command('players/cmd/volume_set', { player_id: entry.playerId, volume_level: next });
                } catch (error) {
                    this.logger.error(`${this.playerName(entry)}: setting volume failed: ${describe(error)}`);
                }
            }
            entry.volumeBusy = false;
            this.scheduleSettle(entry);
        })();
    }

    private run(entry: Entry, action: () => Promise<unknown>): void {
        this.scheduleSettle(entry);
        action()
            .catch((error) => this.logger.error(`${this.playerName(entry)}: command failed: ${describe(error)}`))
            .finally(() => this.scheduleSettle(entry));
    }

    /**
     * Some time after the last command the real state is written again in full: if a command
     * failed or changed nothing, free@home returns to what Music Assistant actually reports.
     */
    private scheduleSettle(entry: Entry): void {
        if (this.stopped)
            return;
        clearTimeout(entry.settleTimer);
        entry.settleTimer = setTimeout(() => {
            if (this.stopped)
                return;
            entry.volumeHeld = false;
            if (entry.sent.available === true)
                entry.sent = { available: true };
            this.update(entry);
        }, this.settleMs);
    }

    private playerName(entry: Entry): string {
        return this.players.get(entry.playerId)?.name ?? entry.playerId;
    }
}

function toListItems(items: MaPlaylist[] | null | undefined): { name: string; uri: string }[] {
    return (items ?? [])
        .map((item) => ({ name: item.name?.trim() ?? '', uri: item.uri ?? '' }))
        .filter((item) => item.name !== '' && item.uri !== '')
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base', numeric: true }) || a.uri.localeCompare(b.uri));
}

function describe(error: unknown): string {
    if (error instanceof Error)
        return error.message || error.name;
    return String(error);
}
