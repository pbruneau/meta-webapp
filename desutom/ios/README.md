# DESUTOM for iPhone

Native SwiftUI version of the DESUTOM web app, for personal use (not distributed
on the App Store). It works offline, with no server and no login. The web version
is independent and unchanged.

## Prerequisites

- A Mac with Xcode 27 and its iOS platform component.
- An Apple account added in Xcode > Settings > Accounts. A free account is
  enough, and appears as a "Personal Team".
- An iPhone with iOS 26 or later, paired with the Mac, with Developer Mode enabled
  (Settings > Privacy & Security > Developer Mode).
- The local, untracked signing configuration:

  ```bash
  cp Config/Local.xcconfig.example Config/Local.xcconfig
  defaults read com.apple.dt.Xcode IDEProvisioningTeamByIdentifier | grep teamID
  ```

  The second command prints the value to set as `DEVELOPMENT_TEAM`.

## Installation

```bash
./install.sh          # first paired iPhone
./install.sh UDID     # specific device
```

The iPhone must be unlocked, and connected by USB or reachable over Wi-Fi.

The first installation may require two confirmations:

- on the Mac, access to the signing key in the keychain ("Always Allow");
- on the iPhone, trust of the developer certificate, in Settings > General >
  VPN & Device Management.

### Renewal

With a free account, the signature is valid for 7 days, after which the app does
not start. Running `./install.sh` again renews it. The script prints the expiry
date: a rebuild can reuse a signature which is still valid, in which case the date
does not move.

With the paid Apple Developer Program, only the team identifier changes, and the
weekly renewal disappears.

## Word lists

The app does no ranking. `tools/build_lexicon.py` ranks the words with the backend
code (`../backend/app.py`) and keeps those made of the letters A to Z. The app only
filters the resulting lists. After a change to `app.py` or to `Lexique383.tsv`, run
from the repository root:

```bash
docker compose run --rm --no-deps -e PYTHONDONTWRITEBYTECODE=1 \
  -v "$PWD/desutom/ios:/ios" desutom-backend python /ios/tools/build_lexicon.py
```

After a change to `requirements.txt`, rebuild the image first with
`docker compose build desutom-backend`.

The script also writes `DesutomTests/fixtures.json`, a set of games answered by
the backend. A test failure after regeneration means that the filtering rules of
the backend have changed, and must be ported to `Desutom/WordEngine.swift`.

## Tests

```bash
xcodebuild test -project Desutom.xcodeproj -scheme Desutom \
  -destination 'platform=iOS Simulator,name=iPhone 17' -derivedDataPath build
```

## Interface

The look and behaviour follow sutom.nocle.fr, using the values of its
[public source](https://framagit.org/JonathanMM/sutom):

- words are typed into the grid with a built-in AZERTY keyboard, whose keys take
  the color of their letter in the added words;
- tapping a letter of the current row changes its color (blue, red, yellow);
- the "." key types a blank, standing for an unknown letter. Unlike in the
  reference game, a row with blanks can be added: a blank puts no constraint on
  the suggestions, so that `M......` lists the words of 7 letters starting with M;
- the first added word fixes the length of the game;
- the letters marked red are shown on the current row, the first letter is filled
  in when typing, and a typed letter matching a found one starts red.

The fonts in `Desutom/Fonts` are Roboto and Roboto Mono, under the Apache License
2.0.

## Differences from the web version

- Words with a space, a hyphen, an apostrophe or a dot are not suggested, as the
  keyboard cannot type these characters in a word.
- Unknown letters can be left blank with the "." key.
- A stacked word can be deleted, and a header button starts a new game.
- The number of suggestions is displayed.
