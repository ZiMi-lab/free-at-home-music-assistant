import { AddOn, FreeAtHome } from '@busch-jaeger/free-at-home';

/**
 * Shared add-on skeleton (kept identical in every add-on, see docs/vyvoj-addonu.md):
 * connects to free@home, follows the add-on configuration and restarts the
 * integration whenever the effective configuration changes.
 */

export interface Running {
    stop(): void;
}

export interface AddonDefinition<TConfig> {
    /** Parses the "default" parameter group; undefined = not configured yet. */
    parseConfig(items: Record<string, unknown>): TConfig | undefined;
    /** Local development fallback built from environment variables. */
    envConfig(): TConfig | undefined;
    /** Creates the virtual devices and starts the integration. */
    start(config: TConfig, freeAtHome: FreeAtHome): Promise<Running>;
}

export function runAddon<TConfig>(definition: AddonDefinition<TConfig>): void {
    const freeAtHome = new FreeAtHome();
    freeAtHome.activateSignalHandling();

    let running: Running | undefined;
    let activeConfig: string | undefined;
    let pending: Promise<void> = Promise.resolve();

    // calls are serialized; an unchanged configuration does not restart anything
    const apply = (config: TConfig | undefined) => {
        pending = pending.then(async () => {
            const serialized = JSON.stringify(config ?? null);
            if (serialized === activeConfig)
                return;
            activeConfig = serialized;

            running?.stop();
            running = undefined;
            if (config === undefined) {
                console.log('Add-on is not configured yet, waiting for configuration');
                return;
            }
            running = await definition.start(config, freeAtHome);
        }).catch((error) => console.error('Applying configuration failed:', error));
    };

    // readMetaData() reads free-at-home-metadata.json from the current working directory
    const addOn = new AddOn.AddOn(AddOn.readMetaData().id);
    addOn.on('configurationChanged', (configuration: AddOn.Configuration) => {
        const items = configuration?.default?.items;
        apply((items && definition.parseConfig(items)) ?? definition.envConfig());
    });
    addOn.connectToConfiguration();

    apply(definition.envConfig());
}
