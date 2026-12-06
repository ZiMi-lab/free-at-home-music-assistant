import { Bridge, PlayerChannel } from './bridge';
import { configFromEnv, parseConfig } from './config';
import { runAddon } from './lifecycle';
import { MaClient } from './maClient';

runAddon({
    parseConfig,
    envConfig: configFromEnv,
    async start(config, freeAtHome) {
        let bridge: Bridge;
        const client = new MaClient({
            url: config.url,
            token: config.token,
            onConnected: () => {
                bridge.sync().catch((error) => {
                    console.error('Loading the state from Music Assistant failed:', error);
                    client.reconnect();
                });
            },
            onDisconnected: () => bridge.setDisconnected(),
            onEvent: (event) => bridge.handleEvent(event),
        });
        bridge = new Bridge({
            api: client,
            // the library's mixin event typings do not match plain interfaces structurally
            createChannel: async (nativeId, name) =>
                await freeAtHome.createMediaPlayerDevice(nativeId, name) as unknown as PlayerChannel,
            favoritesOnly: config.favoritesOnly,
            excludedPlayers: config.excludedPlayers,
        });
        client.start();

        return {
            stop() {
                client.stop();
                bridge.stop();
            },
        };
    },
});
