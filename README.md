# Music Assistant add-on for ABB / Busch-Jaeger free@home

Brings the players of a [Music Assistant](https://www.music-assistant.io/) server into
free@home as media players. The add-on runs on the System Access Point (SysAP) and talks
directly to the Music Assistant websocket API – Home Assistant is not involved.

> **Unofficial community project.** Not affiliated with, endorsed or supported by ABB,
> Busch-Jaeger or the Music Assistant project. Use at your own risk.

## What it does

Every usable Music Assistant player becomes one free@home *media player* device that can be
placed in a room, shown on panels and in the app, linked to rockers and used in scenes.

| free@home | Music Assistant |
| --- | --- |
| play / pause | play / pause of the player |
| next / previous | next / previous track |
| volume (absolute, rocker steps, held rocker) | player volume |
| mute / unmute | player mute |
| shuffle, repeat all / one / off | settings of the active queue |
| playlist selection (playlists and radio stations) | replaces the queue with the playlist or radio station and plays it |
| – | title shown as `Artist – Track`, album cover URL, play state |

- The free@home playlist list holds the Music Assistant library playlists, sorted by name,
  followed by the library **radio stations**, sorted by name – at most 50 entries together,
  playlists first. Everything in the library is offered; the setting *Only favourite playlists
  and radios* limits the list to items marked as **favourite** in Music Assistant.
- Pressing *play* with an empty queue starts the entry (playlist or radio station) selected
  last on that device, otherwise the first one in the list.
- Players that are unavailable in Music Assistant, and all players while the server cannot
  be reached, are shown as unavailable in free@home.
- Players from web browsers, disabled players and players hidden in the Music Assistant UI
  are not added.
- Changes made elsewhere (Music Assistant UI, other apps, the speaker itself) are mirrored.

## Requirements

- free@home System Access Point with firmware 3.0 or newer (add-on support).
- Music Assistant 2.7 or newer (API schema 28+); developed against 2.10.
- The SysAP must reach the Music Assistant server over the network (default port 8095).
- The local API of the SysAP must be activated (needed to install add-ons).

## Installation

1. Download `cz.zimacek.freeathome.musicassistant-<version>.tar` from the
   [latest release](https://github.com/ZiMi-lab/free-at-home-music-assistant/releases/latest)
   (under *Assets*), or build it yourself, see [Development](#development).
2. In the free@home app (mobile app or the web interface of the SysAP) activate the local
   API once: *Settings → free@home settings → Local API → Activate local API*.
3. Upload the file: *Configuration → My system*, section *Other*, tile *Upload*.
4. Open the add-on settings, fill in the parameters below and make sure the add-on is active.
5. The players appear as new devices; place them in rooms as usual.

### Updating

1. Upload the `.tar` of the newer version the same way. Do not delete the installed add-on
   first; it does not have to be switched off either.
2. The SysAP keeps the installed version and marks its tile with a red dot and an update
   icon. Open the add-on and press *Update to x.y.z* to apply the new version. The SysAP
   stops the running version, installs the new one and starts it again within a few
   seconds.
3. Check that the add-on is active and shows the new version (tab *Information*). The
   settings and the existing devices, with their rooms and links, are kept.

### Access token

The add-on needs a long-lived access token of a Music Assistant user:

1. In Music Assistant create a user for the add-on (*Settings → Users*), or use an
   existing one. A regular user is sufficient. The **guest** role has exactly the needed
   permissions (read the library, control players and queues), but Music Assistant does
   not allow long-lived tokens for guest accounts – use a regular user or a custom role.
2. Sign in as that user, open the profile → *Security* and create a long-lived token.
3. Copy the token into the add-on parameter *Access token*.

**The token is valid for one year and is not renewed automatically.** When it expires the
players become unavailable in free@home and the add-on log says that the token was
rejected; create a new token and enter it in the add-on settings. A rejected token is
retried only every five minutes.

If the user is restricted to certain players in Music Assistant, only those are added.

### Parameters

| Parameter | Description |
| --- | --- |
| Music Assistant address | Host name or IP address, optionally with port (`192.168.1.10`, `192.168.1.10:8095`) or a full URL (`http://…`, `https://…`). Without a scheme port 8095 is used. |
| Access token | Long-lived token, see above. |
| Only favourite playlists and radios | Off (default): offer all library playlists and radio stations. On: only those marked as favourite. |
| Excluded players | Optional comma separated list of player names or ids that should not be added. |

## Known limitations

- **Playlist order is not stable for scenes.** A free@home scene stores the *position* of
  an entry in the list. Adding, removing or renaming playlists or radio stations shifts the
  positions (a new playlist also moves every radio station, which come after the playlists),
  so such scenes must be saved again.
- Radio stations share the playlist list: free@home has no separate list for them. They
  appear only if the 50 entries are not used up by playlists.
- No selection of inputs/sources.
- No grouping of players from free@home. Groups made in Music Assistant work: commands for
  a grouped player go to the group's queue.
- Seeking is not supported.
- A player removed from Music Assistant or excluded later stays in free@home as an
  unavailable device (so that it keeps its room and links if it returns); delete it in
  free@home if it is gone for good.
- Renaming a player in Music Assistant does not rename the existing free@home device.
- The album cover is passed as a URL on the Music Assistant server; it is shown only by
  clients that can reach that address.
- Music Assistant must be reachable without TLS client certificates; `https://` / `wss://`
  with a publicly trusted certificate works.

## How state is confirmed

The add-on does not use the library's automatic confirmation. free@home shows "playing",
a volume or a playlist only after Music Assistant has reported it. This keeps the display
truthful when a command fails or a speaker is offline, and it is needed anyway because the
state can change outside free@home. Two details:

- Volume is echoed back immediately, because a held rocker computes its next step from the
  confirmed value; reports from Music Assistant are ignored for two seconds after the last
  volume command so that a ramp is not pulled back by late reports.
- Two seconds after the last command the complete state reported by Music Assistant is
  written again, so a command that failed or changed nothing cannot leave a wrong display.

## Development

```bash
npm install
npm test             # unit tests against a fake Music Assistant server, no SysAP needed
npm run validate     # checks free-at-home-metadata.json
npm run pack         # builds cz.zimacek.freeathome.musicassistant-<version>.tar
```

To run the add-on on a development machine against a SysAP (local API enabled), copy
`.env.example` to `.env`, fill it in and run `npm run dev`. Never run the same add-on
locally and on the SysAP at the same time – both would create the same devices.

Layout: `src/maClient.ts` (Music Assistant websocket client), `src/bridge.ts` (mapping
between players and free@home channels, independent of the SysAP), `src/config.ts`
(parameters), `src/lifecycle.ts` and `src/main.ts` (free@home glue).

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/)
(`fix: …`, `feat: …`); releases are prepared automatically from them, see
[CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
