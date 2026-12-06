import { configFromEnv, parseConfig } from './config';
import { runAddon } from './lifecycle';
import { startPolling } from './poller';

runAddon({
    parseConfig,
    envConfig: configFromEnv,
    async start(config, freeAtHome) {
        // TODO 1: create the virtual devices. Native ids must be stable and [a-zA-Z0-9] only.
        const temperature = await freeAtHome.createWeatherTemperatureSensorDevice('musicassistantTemperature', 'musicassistant temperature');
        temperature.setAutoKeepAlive(true);

        // TODO 2: read the external device and push values into the channels.
        return startPolling('musicassistant', config.pollIntervalSeconds, async () => {
            const response = await fetch(config.url, { signal: AbortSignal.timeout(10_000) });
            if (!response.ok)
                throw new Error(`HTTP ${response.status}`);
            const data = await response.json() as { temperature?: number };
            if (typeof data.temperature === 'number')
                temperature.setTemperature(data.temperature);
        });
    },
});
