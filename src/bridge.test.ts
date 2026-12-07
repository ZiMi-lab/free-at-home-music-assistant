import assert from 'node:assert/strict';
import { after, afterEach, test } from 'node:test';
import { Bridge, BridgeOptions, MaPlayer, MaQueue, formatTitle, toNativeId } from './bridge';
import { MaClient } from './maClient';
import { FakeChannel, FakeMaServer, MemoryLogger, sleep, waitFor } from './testing/fakes';

interface Call {
    command: string;
    args: Record<string, unknown>;
}

/** In-memory Music Assistant: answers the commands the bridge uses and records them. */
class FakeApi {
    readonly calls: Call[] = [];
    players: MaPlayer[] = [];
    queues: MaQueue[] = [];
    playlists: { name: string; uri: string; media_type: string; favorite?: boolean }[] = [];
    radios: { name: string; uri: string; media_type: string; favorite?: boolean }[] = [];
    failing = new Set<string>();

    async command<T>(command: string, args: Record<string, unknown> = {}): Promise<T> {
        this.calls.push({ command, args });
        if (this.failing.has(command))
            throw new Error(`${command} refused`);
        switch (command) {
            case 'players/all':
                return this.players as T;
            case 'player_queues/all':
                return this.queues as T;
            case 'music/playlists/library_items':
                return this.playlists.filter((playlist) => args.favorite !== true || playlist.favorite) as T;
            case 'music/radios/library_items':
                return this.radios.filter((radio) => args.favorite !== true || radio.favorite) as T;
            default:
                return null as T;
        }
    }

    take(): Call[] {
        return this.calls.splice(0).filter((call) => !['players/all', 'player_queues/all', 'music/playlists/library_items',
            'music/radios/library_items'].includes(call.command));
    }
}

const bridges: Bridge[] = [];
afterEach(() => {
    for (const bridge of bridges.splice(0))
        bridge.stop();
});

function setup(options: Partial<BridgeOptions> = {}) {
    const api = new FakeApi();
    const channels = new Map<string, FakeChannel>();
    const names = new Map<string, string>();
    const logger = new MemoryLogger();
    const bridge = new Bridge({
        api,
        createChannel: async (nativeId, name) => {
            const channel = new FakeChannel();
            channels.set(nativeId, channel);
            names.set(nativeId, name);
            return channel.asChannel();
        },
        favoritesOnly: true,
        excludedPlayers: [],
        logger,
        settleMs: 30,
        playlistRefreshMs: 5,
        ...options,
    });
    bridges.push(bridge);
    return { api, bridge, channels, names, logger };
}

const speaker = (overrides: Partial<MaPlayer> = {}): MaPlayer => ({
    player_id: 'up_1234',
    name: 'Speaker',
    type: 'player',
    available: true,
    enabled: true,
    playback_state: 'idle',
    volume_level: 20,
    volume_muted: false,
    ...overrides,
});

const playlists = [
    { name: 'Morning', uri: 'library://playlist/2', media_type: 'playlist', favorite: true },
    { name: 'evening', uri: 'library://playlist/1', media_type: 'playlist', favorite: true },
    { name: 'Party', uri: 'library://playlist/3', media_type: 'playlist' },
];

const radios = [
    { name: 'Radio Jazz', uri: 'library://radio/7', media_type: 'radio', favorite: true },
    { name: 'Classic FM', uri: 'library://radio/5', media_type: 'radio', favorite: true },
    { name: 'News', uri: 'library://radio/6', media_type: 'radio' },
];

const tick = () => sleep(1);

test('toNativeId keeps only letters and digits', () => {
    assert.equal(toNativeId('up_12:34-ab'), 'up1234ab');
    assert.equal(toNativeId('media_player.kitchen'), 'mediaplayerkitchen');
});

test('formatTitle prefers the player media and falls back to the queue item', () => {
    assert.equal(formatTitle({ player_id: 'p', current_media: { artist: 'Artist', title: 'Song' } }), 'Artist – Song');
    assert.equal(formatTitle({ player_id: 'p', current_media: { title: 'Song' } }), 'Song');
    assert.equal(formatTitle({ player_id: 'p' }), '');
    const queue: MaQueue = { queue_id: 'p', current_item: { name: 'A - S', media_item: { name: 'S', artists: [{ name: 'A' }, { name: 'B' }] } } };
    assert.equal(formatTitle({ player_id: 'p' }, queue), 'A, B – S');
    assert.equal(formatTitle({ player_id: 'p' }, { queue_id: 'p', current_item: { name: 'Stream title' } }), 'Stream title');
});

test('creates one device per usable player and skips browser, disabled, hidden and excluded ones', async () => {
    const { api, bridge, channels, names } = setup({ excludedPlayers: ['office', 'up_excluded'] });
    api.players = [
        speaker(),
        speaker({ player_id: 'ha_browser1', name: 'Web' }),
        speaker({ player_id: 'up_disabled', name: 'Disabled', enabled: false }),
        speaker({ player_id: 'up_hidden', name: 'Hidden', hide_in_ui: true }),
        speaker({ player_id: 'up_office', name: 'Office' }),
        speaker({ player_id: 'up_excluded', name: 'Other' }),
        speaker({ player_id: 'proto1', name: 'Protocol', type: 'protocol' }),
        speaker({ player_id: 'grp_1', name: 'Group', type: 'group' }),
    ];
    await bridge.sync();
    assert.deepEqual([...channels.keys()].sort(), ['grp1', 'up1234']);
    assert.equal(names.get('up1234'), 'Speaker');
    assert.equal(channels.get('up1234')!.keepAlive, true);
    assert.ok(channels.get('up1234')!.calls.includes('setAllowedActions'));
});

test('skips a player whose device id collides with another player', async () => {
    const { api, bridge, channels, logger } = setup();
    api.players = [speaker({ player_id: 'ab_1' }), speaker({ player_id: 'ab1', name: 'Twin' })];
    await bridge.sync();
    assert.equal(channels.size, 1);
    assert.match(logger.errors[0], /Twin/);
});

test('mirrors the Music Assistant state to the channel and writes only changes', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker({
        playback_state: 'playing',
        volume_level: 35,
        current_media: { artist: 'Artist', title: 'Song', image_url: 'http://ma.example/imageproxy/abc?size=512' },
    })];
    api.queues = [{ queue_id: 'up_1234', items: 12, shuffle_enabled: true, repeat_mode: 'all', sources: [{ uri: 'library://playlist/2', media_type: 'playlist' }] }];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    const calls = channel.take();
    for (const expected of ['setPlaylists:evening|Morning', 'setPlaying', 'setTitle:Artist – Song',
        'setCoverUrl:http://ma.example/imageproxy/abc?size=512', 'setVolume:35', 'setUnMute', 'setShuffle', 'setRepeat', 'setPlaylistIndex:1'])
        assert.ok(calls.includes(expected), `missing ${expected} in ${calls.join(', ')}`);

    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: { ...api.players[0] } });
    assert.deepEqual(channel.take(), [], 'an unchanged state writes nothing');

    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: { ...api.players[0], playback_state: 'paused', volume_muted: true } });
    assert.deepEqual(channel.take(), ['setPaused', 'setMute']);

    bridge.handleEvent({ event: 'queue_updated', object_id: 'up_1234', data: { queue_id: 'up_1234', items: 3, shuffle_enabled: false, repeat_mode: 'one', sources: [] } });
    assert.deepEqual(channel.take(), ['setShuffleOff', 'setRepeatOne', 'setPlaylistIndex']);
});

test('offers favourite playlists by default and all of them when the filter is off', async () => {
    const favourites = setup();
    favourites.api.playlists = playlists;
    favourites.api.players = [speaker()];
    await favourites.bridge.sync();
    assert.deepEqual(favourites.channels.get('up1234')!.playlists, ['evening', 'Morning']);
    assert.equal(favourites.api.calls.find((call) => call.command === 'music/playlists/library_items')!.args.favorite, true);

    const all = setup({ favoritesOnly: false });
    all.api.playlists = playlists;
    all.api.players = [speaker()];
    await all.bridge.sync();
    assert.deepEqual(all.channels.get('up1234')!.playlists, ['evening', 'Morning', 'Party']);
});

test('limits the number of playlists', async () => {
    const { api, bridge, channels } = setup({ favoritesOnly: false });
    api.playlists = Array.from({ length: 80 }, (_, index) => ({ name: `List ${index + 1}`, uri: `library://playlist/${index}`, media_type: 'playlist' }));
    api.players = [speaker()];
    await bridge.sync();
    const names = channels.get('up1234')!.playlists;
    assert.equal(names.length, 50);
    assert.deepEqual(names.slice(0, 3), ['List 1', 'List 2', 'List 3']);
});

test('offers radio stations after the playlists, with the same favourite filter', async () => {
    const favourites = setup();
    favourites.api.playlists = playlists;
    favourites.api.radios = radios;
    favourites.api.players = [speaker()];
    await favourites.bridge.sync();
    assert.deepEqual(favourites.channels.get('up1234')!.playlists, ['evening', 'Morning', 'Classic FM', 'Radio Jazz']);
    assert.equal(favourites.api.calls.find((call) => call.command === 'music/radios/library_items')!.args.favorite, true);

    const all = setup({ favoritesOnly: false });
    all.api.playlists = playlists;
    all.api.radios = radios;
    all.api.players = [speaker()];
    await all.bridge.sync();
    assert.deepEqual(all.channels.get('up1234')!.playlists, ['evening', 'Morning', 'Party', 'Classic FM', 'News', 'Radio Jazz']);
});

test('playlists take precedence over radio stations within the limit', async () => {
    const { api, bridge, channels, logger } = setup({ favoritesOnly: false });
    api.playlists = Array.from({ length: 48 }, (_, index) => ({ name: `List ${index + 1}`, uri: `library://playlist/${index}`, media_type: 'playlist' }));
    api.radios = radios;
    api.players = [speaker()];
    await bridge.sync();
    const names = channels.get('up1234')!.playlists;
    assert.equal(names.length, 50);
    assert.deepEqual(names.slice(47), ['List 48', 'Classic FM', 'News']);
    assert.match(logger.logs.join('\n'), /48 matching playlists and 3 radio stations, only the first 50/);
});

test('selecting a radio station plays it and a playing station is shown as selected', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.radios = radios;
    api.players = [speaker()];
    api.queues = [{ queue_id: 'up_1234', items: 0 }];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    api.take();
    channel.take();

    channel.emit('playlist', 3);
    await tick();
    assert.deepEqual(api.take(), [{ command: 'player_queues/play_media', args: { queue_id: 'up_1234', media: 'library://radio/7', option: 'replace' } }]);

    bridge.handleEvent({ event: 'queue_updated', object_id: 'up_1234', data: {
        queue_id: 'up_1234', items: 1, current_item: { name: 'Radio Jazz', media_item: { name: 'Radio Jazz', uri: 'library://radio/7' } },
    } });
    assert.equal(channel.last('setPlaylistIndex'), '3');

    // with nothing left in the queue, play resumes the station selected last
    bridge.handleEvent({ event: 'queue_updated', object_id: 'up_1234', data: { queue_id: 'up_1234', items: 0 } });
    channel.emit('play');
    await tick();
    assert.equal(api.take()[0].args.media, 'library://radio/7');
});

test('playlists stay usable when the radio stations cannot be loaded', async () => {
    const { api, bridge, channels, logger } = setup();
    api.playlists = playlists;
    api.radios = radios;
    api.failing.add('music/radios/library_items');
    api.players = [speaker()];
    await bridge.sync();
    assert.deepEqual(channels.get('up1234')!.playlists, ['evening', 'Morning']);
    assert.match(logger.errors[0], /Loading radio stations failed: music\/radios\/library_items refused/);
});

test('reloads the list when radio stations change', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker()];
    await bridge.sync();
    const channel = channels.get('up1234')!;

    api.radios = radios;
    bridge.handleEvent({ event: 'media_item_updated', object_id: 'library://radio/7', data: { media_type: 'radio' } });
    await waitFor(() => channel.playlists.length === 4, 'radio reload');

    api.radios = [];
    bridge.handleEvent({ event: 'media_item_deleted', object_id: 'library://radio/7' });
    await waitFor(() => channel.playlists.length === 2, 'radio reload after delete');
});

test('reloads the playlists when the library or the favourites change', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker()];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    channel.take();

    api.playlists = [...playlists, { name: 'Dinner', uri: 'library://playlist/4', media_type: 'playlist', favorite: true }];
    bridge.handleEvent({ event: 'media_item_updated', object_id: 'library://track/9', data: { media_type: 'track' } });
    await sleep(30);
    assert.deepEqual(channel.take(), [], 'track changes do not reload playlists');

    bridge.handleEvent({ event: 'media_item_updated', object_id: 'library://playlist/4', data: { media_type: 'playlist' } });
    await waitFor(() => channel.playlists.length === 3, 'playlist reload');
    assert.deepEqual(channel.playlists, ['Dinner', 'evening', 'Morning']);

    api.playlists = playlists;
    bridge.handleEvent({ event: 'media_item_deleted', object_id: 'library://playlist/4' });
    await waitFor(() => channel.playlists.length === 2, 'playlist reload after delete');
});

test('translates channel events to Music Assistant commands', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker({ current_media: { title: 'Song' } })];
    api.queues = [{ queue_id: 'up_1234', items: 5 }];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    api.take();

    for (const event of ['play', 'pause', 'next', 'previous', 'mute', 'unMute', 'shuffle', 'shuffleOff', 'repeat', 'repeatOne', 'repeatOff'])
        channel.emit(event);
    channel.emit('playlist', 1);
    await tick();
    const id = { player_id: 'up_1234' };
    const queue = { queue_id: 'up_1234' };
    assert.deepEqual(api.take(), [
        { command: 'players/cmd/play', args: id },
        { command: 'players/cmd/pause', args: id },
        { command: 'players/cmd/next', args: id },
        { command: 'players/cmd/previous', args: id },
        { command: 'players/cmd/volume_mute', args: { ...id, muted: true } },
        { command: 'players/cmd/volume_mute', args: { ...id, muted: false } },
        { command: 'player_queues/shuffle', args: { ...queue, shuffle_enabled: true } },
        { command: 'player_queues/shuffle', args: { ...queue, shuffle_enabled: false } },
        { command: 'player_queues/repeat', args: { ...queue, repeat_mode: 'all' } },
        { command: 'player_queues/repeat', args: { ...queue, repeat_mode: 'one' } },
        { command: 'player_queues/repeat', args: { ...queue, repeat_mode: 'off' } },
        { command: 'player_queues/play_media', args: { ...queue, media: 'library://playlist/2', option: 'replace' } },
    ]);
});

test('play with an empty queue starts the last selected playlist, otherwise the first one', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker()];
    api.queues = [{ queue_id: 'up_1234', items: 0 }];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    api.take();

    channel.emit('play');
    await tick();
    assert.deepEqual(api.take(), [{ command: 'player_queues/play_media', args: { queue_id: 'up_1234', media: 'library://playlist/1', option: 'replace' } }]);

    channel.emit('playlist', 1);
    await tick();
    api.take();
    channel.emit('play');
    await tick();
    assert.equal(api.take()[0].args.media, 'library://playlist/2');
});

test('play without playlists and with an empty queue still asks Music Assistant to play', async () => {
    const { api, bridge, channels } = setup();
    api.players = [speaker()];
    await bridge.sync();
    api.take();
    channels.get('up1234')!.emit('play');
    await tick();
    assert.deepEqual(api.take().map((call) => call.command), ['players/cmd/play']);
});

test('shuffle goes to the active queue and new media to the sync leader', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    api.players = [speaker({ player_id: 'child', name: 'Child', synced_to: 'leader', active_source: 'leader' }), speaker({ player_id: 'leader', name: 'Leader' })];
    api.queues = [{ queue_id: 'leader', items: 4 }, { queue_id: 'child', items: 0 }];
    await bridge.sync();
    api.take();
    const channel = channels.get('child')!;
    channel.emit('shuffle');
    channel.emit('playlist', 0);
    await tick();
    assert.deepEqual(api.take().map((call) => call.args.queue_id), ['leader', 'leader']);
});

test('volume is confirmed at once, coalesced and not pulled back by late reports', async () => {
    const { api, bridge, channels } = setup();
    let release: (() => void) | undefined;
    const original = api.command.bind(api);
    api.command = async <T>(command: string, args: Record<string, unknown> = {}): Promise<T> => {
        const result = await original<T>(command, args);
        if (command === 'players/cmd/volume_set' && args.volume_level === 24)
            await new Promise<void>((resolve) => release = resolve);
        return result;
    };
    api.players = [speaker()];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    channel.take();
    api.take();

    channel.emit('volume', 24);
    channel.emit('volume', 28);
    channel.emit('volume', 32.4);
    assert.deepEqual(channel.take(), ['setVolume:24', 'setVolume:28', 'setVolume:32']);
    await waitFor(() => release !== undefined, 'first volume command');

    // a late report of an older value must not move the volume back while the ramp is running
    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: speaker({ volume_level: 24 }) });
    assert.deepEqual(channel.take(), []);
    release!();
    await tick();
    assert.deepEqual(api.take().map((call) => call.args.volume_level), [24, 32]);

    // after things settle the value reported by Music Assistant wins
    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: speaker({ volume_level: 30 }) });
    await waitFor(() => channel.last('setVolume') === '30', 'settled volume');
});

test('a failed command is logged and the real state is written again', async () => {
    const { api, bridge, channels, logger } = setup();
    api.players = [speaker({ playback_state: 'paused', current_media: { title: 'Song' } })];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    channel.take();
    api.failing.add('players/cmd/play');

    channel.emit('play');
    await waitFor(() => channel.calls.includes('setPaused'), 'state restored');
    assert.match(logger.errors[0], /Speaker: command failed: players\/cmd\/play refused/);
});

test('marks unavailable and removed players as unresponsive and brings them back', async () => {
    const { api, bridge, channels } = setup();
    api.players = [speaker({ playback_state: 'playing' })];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    channel.take();

    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: speaker({ available: false }) });
    assert.deepEqual(channel.take(), ['setUnresponsive']);
    assert.equal(channel.keepAlive, false);
    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: speaker({ available: false, volume_level: 50 }) });
    assert.deepEqual(channel.take(), [], 'no state is written while unavailable');

    bridge.handleEvent({ event: 'player_updated', object_id: 'up_1234', data: speaker({ playback_state: 'playing' }) });
    const calls = channel.take();
    assert.equal(calls[0], 'triggerKeepAlive');
    assert.ok(calls.includes('setPlaying') && calls.includes('setVolume:20'));
    assert.equal(channel.keepAlive, true);

    bridge.handleEvent({ event: 'player_removed', object_id: 'up_1234' });
    assert.deepEqual(channel.take(), ['setUnresponsive']);
});

test('all devices become unresponsive while Music Assistant is disconnected', async () => {
    const { api, bridge, channels } = setup();
    api.players = [speaker()];
    await bridge.sync();
    const channel = channels.get('up1234')!;
    channel.take();
    bridge.setDisconnected();
    assert.deepEqual(channel.take(), ['setUnresponsive']);
    await bridge.sync();
    assert.equal(channel.take()[0], 'triggerKeepAlive');
});

test('a player added later gets its device with the current playlists', async () => {
    const { api, bridge, channels } = setup();
    api.playlists = playlists;
    await bridge.sync();
    assert.equal(channels.size, 0);
    bridge.handleEvent({ event: 'player_added', object_id: 'up_new', data: speaker({ player_id: 'up_new', name: 'New' }) });
    bridge.handleEvent({ event: 'player_updated', object_id: 'up_new', data: speaker({ player_id: 'up_new', name: 'New', volume_level: 11 }) });
    await waitFor(() => channels.get('upnew')?.last('setVolume') === '11', 'new device');
    assert.equal(channels.size, 1);
    assert.deepEqual(channels.get('upnew')!.playlists, ['evening', 'Morning']);
});

// ---------------------------------------------------------------- end to end over a websocket

let server: FakeMaServer | undefined;
let client: MaClient | undefined;
after(async () => {
    client?.stop();
    await server?.close();
});

test('end to end: client and bridge against a fake Music Assistant server', async () => {
    server = new FakeMaServer();
    await server.listening();
    server.handle('players/all', [speaker()]);
    server.handle('player_queues/all', [{ queue_id: 'up_1234', items: 0 }]);
    server.handle('music/playlists/library_items', playlists.slice(0, 2));
    server.handle('music/radios/library_items', radios.slice(0, 1));

    const channel = new FakeChannel();
    const logger = new MemoryLogger();
    let bridge!: Bridge;
    client = new MaClient({
        url: server.url,
        token: 'good-token',
        logger,
        minReconnectDelayMs: 10,
        onConnected: () => void bridge.sync(),
        onDisconnected: () => bridge.setDisconnected(),
        onEvent: (event) => bridge.handleEvent(event),
    });
    bridge = new Bridge({ api: client, createChannel: async () => channel.asChannel(), favoritesOnly: true, excludedPlayers: [], logger, settleMs: 30 });
    bridges.push(bridge);
    client.start();

    await waitFor(() => channel.last('setVolume') === '20', 'initial state');
    assert.deepEqual(server.sent('music/playlists/library_items')[0], { limit: 500, order_by: 'sort_name', favorite: true });

    channel.emit('playlist', 0);
    await waitFor(() => server!.sent('player_queues/play_media').length === 1, 'play_media');
    assert.deepEqual(server.sent('player_queues/play_media')[0], { queue_id: 'up_1234', media: 'library://playlist/1', option: 'replace' });
    assert.deepEqual(server.sent('music/radios/library_items')[0], { limit: 500, order_by: 'sort_name', favorite: true });
    assert.deepEqual(channel.playlists, ['evening', 'Morning', 'Radio Jazz']);

    channel.emit('playlist', 2);
    await waitFor(() => server!.sent('player_queues/play_media').length === 2, 'play_media radio');
    assert.deepEqual(server.sent('player_queues/play_media')[1], { queue_id: 'up_1234', media: 'library://radio/7', option: 'replace' });

    server.emit('player_updated', 'up_1234', speaker({ playback_state: 'playing', current_media: { artist: 'Artist', title: 'Song' } }));
    await waitFor(() => channel.last('setTitle') === 'Artist – Song', 'title');
    assert.ok(channel.calls.includes('setPlaying'));

    channel.take();
    server.dropConnections();
    await waitFor(() => channel.calls.includes('setUnresponsive'), 'unresponsive after disconnect');
    await waitFor(() => channel.calls.includes('triggerKeepAlive'), 'responsive after reconnect');
});
