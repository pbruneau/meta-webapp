#!/bin/bash
# Build DESUTOM and install it on an iPhone.
# Usage: ./install.sh [device UDID]
# Without argument, the first paired iPhone is used.
set -euo pipefail

cd "$(dirname "$0")"

if [[ ! -f Config/Local.xcconfig ]]; then
    echo "Config/Local.xcconfig is missing, see README.md." >&2
    exit 1
fi

device="${1:-}"
if [[ -z "$device" ]]; then
    list="$(mktemp)"
    trap 'rm -f "$list"' EXIT
    xcrun devicectl list devices --json-output "$list" >/dev/null
    device="$(/usr/bin/python3 -I -c '
import json, sys
for d in json.load(open(sys.argv[1]))["result"]["devices"]:
    hardware = d["hardwareProperties"]
    if (hardware.get("deviceType") == "iPhone" and hardware.get("reality") == "physical"
            and d["connectionProperties"].get("pairingState") == "paired"):
        print(hardware["udid"])
        break
' "$list")"
fi
if [[ -z "$device" ]]; then
    echo "No paired iPhone found." >&2
    exit 1
fi

xcodebuild -project Desutom.xcodeproj -scheme Desutom -configuration Release \
    -destination "id=$device" -derivedDataPath build \
    -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
    -quiet build

app="build/Build/Products/Release-iphoneos/Desutom.app"
xcrun devicectl device install app --device "$device" "$app"

expiry="$(security cms -D -i "$app/embedded.mobileprovision" | plutil -extract ExpirationDate raw -o - -)"
echo "Installed. The signature is valid until $expiry (UTC)."
