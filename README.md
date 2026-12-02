# sn11rg-soundbar

Controlling the soundbar from the TV, when Wowcast doesn't work.

A webOS homebrew app that controls an **LG SN11RG** soundbar straight from an LG TV (built for a rooted LG C4). It talks to the soundbar over the home network, so LG's phone app isn't needed.

## What it controls

| Tab | Settings |
| --- | --- |
| Sound | Volume, mute, sound mode, bass, treble, night mode, dynamic range control, auto volume |
| Speakers | Subwoofer, centre, rear and height levels, rear speakers on/off, DTS Neural:X, test tone |
| Delay | Audio delay (AV sync), reset to 0 |
| Input | eARC, HDMI, optical, Bluetooth, Wi-Fi, USB (whatever the soundbar reports) |
| Settings | Auto power, auto display off, TV remote control, Bluetooth standby, Bluetooth restriction, sleep timer |
| Connection | Soundbar address, automatic search, reconnect, raw data viewer |

Works with the normal remote (▲▼ move, ◀▶ change, OK select, BACK) and the Magic Remote pointer. On first launch it searches the TV's network for the soundbar and connects by itself.

## Install

The TV and the soundbar must both be on the same network, and the soundbar must be set up on Wi-Fi.

### From the Homebrew Channel

In the Homebrew Channel, open **Settings**, add this repository, then find **Soundbar** in the app list and install it:

```
https://raw.githubusercontent.com/samstevenson3265-design/sn11rg-soundbar/main/webosbrew/apps.json
```

New versions show up there with an **Update** button.

### Over SSH

Needs a rooted TV with SSH (for example via [RootMyTV](https://rootmy.tv)). The .ipk is in [`webosbrew/`](webosbrew).

```sh
scp com.sam.sn11rg_1.0.0_all.ipk root@TV-IP:/tmp/
ssh root@TV-IP
luna-send -i luna://com.webos.appInstallService/dev/install '{"id":"com.ares.defaultName","ipkUrl":"/tmp/com.sam.sn11rg_1.0.0_all.ipk","subscribe":true}'
```

Press Ctrl+C once it says `installed`. The app appears as **Soundbar**.

## Build

Needs Node.js and the webOS CLI (`npm install -g @webos-tools/cli`).

```sh
npm run package   # builds dist/com.sam.sn11rg_<version>_all.ipk
npm test          # runs the service against a fake soundbar
npm run release   # builds, then updates webosbrew/ (the Homebrew Channel listing)
```

To publish a new version: bump `version` in `app/appinfo.json`, run `npm run release`, then commit and push.

## How it works

```
app/       web UI that runs on the TV (index.html, app.js, style.css)
service/   webOS JS service (Node) that keeps the connection to the soundbar
  soundbar.js   protocol, connection, network search (plain Node, testable anywhere)
  service.js    luna methods the app calls: events, connect, set, testTone, refresh, scan
tests/     fake soundbar + a stand-in for webos-service, for testing off the TV
tools/     update-homebrew-repo.js, which writes the Homebrew Channel listing
webosbrew/ the listing (apps.json), icon and current .ipk the Homebrew Channel installs
```

LG Wi-Fi soundbars listen on TCP port 9741. Each message is `0x10`, a 4-byte big-endian length, then AES-256-CBC encrypted JSON such as `{"cmd":"set","msg":"SETTING_VIEW_INFO","data":{"i_av_sync":10}}`. The protocol details come from Google's [python-temescal](https://github.com/google/python-temescal) (Apache-2.0), the library Home Assistant's LG soundbar integration uses.

## Not yet confirmed on a real SN11RG

- **Delay units:** the app shows the soundbar's raw `i_av_sync` number. It may be milliseconds or steps of 10 ms.
- **Bass and treble** (`i_bass` / `i_treble`) and the **sleep timer** (`i_sleep_time`) are reported by some LG soundbars, but setting them hasn't been tested.
- Any control the soundbar doesn't report shows "Not reported by soundbar". The Connection tab's raw data viewer shows everything it does report.

Factory reset is deliberately not exposed.
