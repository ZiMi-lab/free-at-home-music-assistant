import assert from 'node:assert/strict';
import { test } from 'node:test';
import { configFromEnv, parseConfig, toWebsocketUrl } from './config';

test('toWebsocketUrl accepts hosts and URLs', () => {
    assert.equal(toWebsocketUrl('ma.example'), 'ws://ma.example:8095/ws');
    assert.equal(toWebsocketUrl(' 192.0.2.10:9000 '), 'ws://192.0.2.10:9000/ws');
    assert.equal(toWebsocketUrl('http://192.0.2.10:8095/'), 'ws://192.0.2.10:8095/ws');
    assert.equal(toWebsocketUrl('https://ma.example/music'), 'wss://ma.example/music/ws');
    assert.equal(toWebsocketUrl('ws://ma.example:8095/ws'), 'ws://ma.example:8095/ws');
    assert.equal(toWebsocketUrl(''), undefined);
    assert.equal(toWebsocketUrl('ftp://ma.example'), undefined);
});

test('parseConfig requires address and token and applies defaults', () => {
    assert.equal(parseConfig({}), undefined);
    assert.equal(parseConfig({ url: 'ma.example' }), undefined);
    assert.equal(parseConfig({ token: 'abc' }), undefined);
    assert.deepEqual(parseConfig({ url: 'ma.example', token: ' abc ' }), {
        url: 'ws://ma.example:8095/ws',
        token: 'abc',
        favoritesOnly: true,
        excludedPlayers: [],
    });
});

test('parseConfig reads booleans delivered as strings and the exclusion list', () => {
    const config = parseConfig({
        url: 'ma.example',
        token: 'abc',
        favoritesOnly: 'false',
        excludedPlayers: ' Kitchen, ,OFFICE speaker ',
    });
    assert.equal(config?.favoritesOnly, false);
    assert.deepEqual(config?.excludedPlayers, ['kitchen', 'office speaker']);
    assert.equal(parseConfig({ url: 'ma.example', token: 'abc', favoritesOnly: false })?.favoritesOnly, false);
});

test('configFromEnv maps ADDON_* variables', () => {
    assert.equal(configFromEnv({}), undefined);
    const config = configFromEnv({ ADDON_URL: 'ma.example', ADDON_TOKEN: 't', ADDON_FAVORITES_ONLY: '0' });
    assert.equal(config?.url, 'ws://ma.example:8095/ws');
    assert.equal(config?.favoritesOnly, false);
});
