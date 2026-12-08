#!/bin/bash
# Build the Spaceterm iPhone app and install it on your paired iPhone.
#
#   npm run mobile:ios
#   install.sh --over-the-air <secret>
#
# Works over Wi-Fi once the phone has been paired with Xcode once (see
# src/mobile/README.md). --over-the-air is for a phone that is not on the
# Mac's network: it builds the app as a download the Spaceterm server offers at
# https://<this Mac>/install/<secret>/, for the phone to install itself
# (src/server/mobile-install.ts), and prints that download's manifest URL last. The app is a wrapper around the web app the server
# serves, so most changes need no rebuild here — only changes to this folder.
#
# With several iPhones paired, the script never guesses: an install guessed
# onto another phone (a spare on the desk, someone else's) leaves the one that
# asked waiting forever for its replacement, and puts this Mac's keys on a
# phone that should not have them (December 7). Either
#   SPACETERM_IOS_INSTALL_ID=<id>  the asking app's own id, which the server
#                                  passes on; the script finds the phone whose
#                                  copy of the app holds it, or
#   SPACETERM_IOS_DEVICE=<name or identifier>  says which, by hand.
# And ~/.spaceterm/iphones, if it exists, lists the only phones the app may go
# on (a name or UDID a line): the rest stay paired for other software but are
# never candidates, a phone paired later included.
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
config="$here/Local.xcconfig"

# Who signs the app. Each person building it signs with their own Apple team,
# so this lives in a file that is not committed (see .gitignore).
xcconfig_value() {
  [ -f "$config" ] || return 0
  sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*\([^[:space:]/]*\).*/\1/p" "$config" | tail -1
}
team_id="$(xcconfig_value DEVELOPMENT_TEAM)"
bundle_id="$(xcconfig_value PRODUCT_BUNDLE_IDENTIFIER)"
if [ -z "$team_id" ] || [ -z "$bundle_id" ]; then
  # The teams Xcode is signed in to (Xcode → Settings → Accounts), to suggest one.
  teams="$(defaults export com.apple.dt.Xcode - 2>/dev/null | python3 -c '
import plistlib, sys
try:
    prefs = plistlib.loads(sys.stdin.buffer.read())
except Exception:
    sys.exit(0)
seen = set()
for teams in (prefs.get("IDEProvisioningTeamByIdentifier") or {}).values():
    for t in teams:
        if t.get("teamID") and t["teamID"] not in seen:
            seen.add(t["teamID"])
            print("  DEVELOPMENT_TEAM = %s   // %s (%s)" % (t["teamID"], t.get("teamName", ""), t.get("teamType", "")))
' || true)"
  echo "The iPhone app needs your own Apple signing team and bundle id, in"
  echo "src/mobile/ios/Local.xcconfig (not committed). Create it with:"
  echo
  echo "  DEVELOPMENT_TEAM = <your team id>"
  echo "  PRODUCT_BUNDLE_IDENTIFIER = com.<you>.spaceterm"
  echo
  if [ -n "$teams" ]; then
    echo "Teams Xcode knows on this Mac:"
    echo "$teams"
  else
    echo "Xcode has no team on this Mac yet: sign in under Xcode → Settings → Accounts"
    echo "(a free Apple ID works), then run this again to see your team id."
  fi
  echo
  echo "Spaceterm's iPhone app isn't set up on this Mac yet: create src/mobile/ios/Local.xcconfig."
  exit 1
fi

# This Mac's pairing URL, then any other Mac's from ~/.spaceterm/other-macs:
# the app tries them all and keeps whichever answers first.
urls="$(cd "$repo" && npx tsx src/cli/mobile-link.ts --urls)"
# What this app is built from, so the page can tell when a newer one exists
# (native-version.mjs; the web build publishes the current one).
native_version="$(node "$here/native-version.mjs")"
# Every build a newer version than the last. A download whose version matched
# the installed app's was asked for, fetched, then never installed, without a
# word (November 1); a newer version is the likely cure. The cable install does not
# care, but has it too, so a download after one is still newer. Seconds since
# 2026, so each part stays well inside what a bundle version allows.
build_number="$(( $(date +%s) - 1767225600 ))"
version_settings=(MARKETING_VERSION="1.0.$build_number" CURRENT_PROJECT_VERSION="$build_number")

# The app's own tailnet node is libtailscale, built from Go once and kept in
# build/libtailscale until its pinned commit changes.
"$here/libtailscale.sh"

if [ "${1:-}" = "--over-the-air" ]; then
  secret="${2:?--over-the-air needs the secret the download is served under}"
  # This Mac's own pairing URL comes first; the download is served beside it.
  own="${urls%% *}"
  base="${own%%#*}install/$secret"
  out="$here/build/over-the-air"
  archive="$here/build/SpacetermMobile.xcarchive"
  rm -rf "$out" "$archive"
  mkdir -p "$out"
  echo "Building a download of the app…"
  xcodebuild \
    -project "$here/SpacetermMobile.xcodeproj" \
    -scheme SpacetermMobile \
    -sdk iphoneos \
    -configuration Release \
    -archivePath "$archive" \
    -allowProvisioningUpdates \
    -allowProvisioningDeviceRegistration \
    -xcconfig "$config" \
    SPACETERM_URLS="$urls" \
    SPACETERM_NATIVE_VERSION="$native_version" \
    "${version_settings[@]}" \
    archive 2>&1 | grep -E "error:|ARCHIVE (SUCCEEDED|FAILED)" || true
  [ -d "$archive" ] || { echo "Build or signing failed; see the errors above."; exit 1; }
  # Signed for development, as the cable install is: an install from a link
  # takes it on any phone the team's profile lists, which Xcode's automatic
  # signing keeps up to date. (Ad hoc would need a distribution certificate,
  # and the account's latest program agreement accepted.) The manifest wants
  # both images, though the phone only shows one while it downloads.
  cat > "$out/export.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>method</key><string>debugging</string>
  <key>manifest</key><dict>
    <key>appURL</key><string>$base/SpacetermMobile.ipa</string>
    <key>displayImageURL</key><string>$base/icon.png</string>
    <key>fullSizeImageURL</key><string>$base/icon.png</string>
  </dict>
</dict></plist>
PLIST
  xcodebuild -exportArchive \
    -archivePath "$archive" \
    -exportPath "$out" \
    -exportOptionsPlist "$out/export.plist" \
    -allowProvisioningUpdates 2>&1 | grep -E "error:|EXPORT (SUCCEEDED|FAILED)" || true
  [ -f "$out/SpacetermMobile.ipa" ] && [ -f "$out/manifest.plist" ] || { echo "Exporting the app failed; see the errors above."; exit 1; }
  cp "$archive/Products/Applications/SpacetermMobile.app/AppIcon60x60@2x.png" "$out/icon.png"
  echo "$base/manifest.plist"
  exit 0
fi

devices_json="$(mktemp)"
trap 'rm -f "$devices_json"' EXIT
xcrun devicectl list devices --json-output "$devices_json" >/dev/null

# "<coredevice identifier>\t<name>\t<tunnel state>" of the best paired iPhone.
# Tab-separated: names have spaces in them ("Chris’s iPhone").
pick_status=0
allowed_file="${SPACETERM_HOME:-$HOME/.spaceterm}/iphones"
picked="$(python3 - "$devices_json" "${SPACETERM_IOS_DEVICE:-}" "${SPACETERM_IOS_INSTALL_ID:-}" "$bundle_id" "$allowed_file" <<'PY'
import json, os, plistlib, subprocess, sys, tempfile
devices = json.load(open(sys.argv[1]))["result"]["devices"]
want, install_id, bundle_id, allowed_file = sys.argv[2], sys.argv[3], sys.argv[4], sys.argv[5]
allowed = None
if os.path.exists(allowed_file):
    with open(allowed_file) as f:
        allowed = {line.strip() for line in f if line.strip() and not line.lstrip().startswith("#")}
found = []
left_out = []
for d in devices:
    hw, conn, props = d.get("hardwareProperties", {}), d.get("connectionProperties", {}), d.get("deviceProperties", {})
    # Simulators are iOS and "paired" too; one picked here fails only at
    # install time, after a whole build (November 12: "Install Application is
    # not supported by this device").
    if hw.get("platform") != "iOS" or hw.get("reality") != "physical" or conn.get("pairingState") != "paired":
        continue
    # The app is iPhone-only. A paired iPad whose tunnel was up got the
    # install instead of the iPhone that asked for it (December 1).
    if hw.get("deviceType") != "iPhone":
        continue
    name = props.get("name", "")
    if allowed is not None and not allowed & {name, d["identifier"], hw.get("udid")}:
        left_out.append(name)
        continue
    if want and want not in (name, d["identifier"], hw.get("udid")):
        continue
    found.append((d["identifier"], name, conn.get("tunnelState", "")))
if not found and left_out:
    print(f"The only paired iPhones ({', '.join(left_out)}) are not in {allowed_file}, so the app was not installed "
          "anywhere. Add this phone's name to that file to allow it.", file=sys.stderr)
    sys.exit(3)

def install_id_on(identifier):
    """The id in that phone's copy of the app (WebViewController.installID), or None."""
    with tempfile.TemporaryDirectory() as tmp:
        dest = os.path.join(tmp, "prefs.plist")
        try:
            subprocess.run(["xcrun", "devicectl", "device", "copy", "from", "--device", identifier,
                            "--domain-type", "appDataContainer", "--domain-identifier", bundle_id,
                            "--source", f"Library/Preferences/{bundle_id}.plist", "--destination", dest],
                           check=True, capture_output=True, timeout=30)
            with open(dest, "rb") as f:
                return plistlib.load(f).get("spaceterm.installID")
        except Exception:
            return None

if install_id and not want:
    reachable = [f for f in found if f[2] != "unavailable"]
    matches = [f for f in reachable if install_id_on(f[0]) == install_id]
    if matches:
        found = matches[:1]
    elif len(reachable) < len(found):
        # Not among the phones in reach, so one of those out of it: the
        # download it gets instead (status 2) goes to whoever opens the link,
        # which is the phone that asked.
        found = [f for f in found if f[2] == "unavailable"][:1]
    else:
        names = ", ".join(f[1] for f in found) or "none"
        print(f"None of the iPhones paired with this Mac ({names}) has the app that asked, so it was not installed anywhere.", file=sys.stderr)
        sys.exit(3)
# One phone, or none: never a guess between several. The best-connected one
# was the guess until December 7, when it went to another iPhone on the desk.
if len(found) > 1:
    names = ", ".join(f[1] for f in found)
    print(f"Several iPhones are paired with this Mac ({names}), and this app is too old to say which it is, "
          "so it was not installed anywhere. Install once from the Mac with SPACETERM_IOS_DEVICE=<name> npm run mobile:ios.",
          file=sys.stderr)
    sys.exit(3)
if found:
    print(*found[0], sep="\t")
PY
)" || pick_status=$?
# 3: no one phone is the one, and the script has said why.
[ "$pick_status" = 3 ] && exit 1
IFS=$'\t' read -r device_id device_name device_tunnel <<< "$picked" || true

if [ -z "${device_id:-}" ]; then
  echo "No paired iPhone found. Pair it once: connect it by cable, open Xcode → Window →"
  echo "Devices and Simulators, select it, and tick \"Connect via network\". On the phone,"
  echo "trust this Mac and turn on Settings → Privacy & Security → Developer Mode."
  exit 1
fi
# Paired but out of reach — another network, Wi-Fi off, powered down. The
# install would fail anyway, after a whole build; say so now, plainly, and
# with its own status: the server takes 2 as its cue to offer the phone a
# download instead (--over-the-air). (The phone's update badge shows this
# script's last line.)
if [ "${device_tunnel:-}" = "unavailable" ]; then
  echo "${device_name} isn't reachable from this Mac. Join the Mac's Wi-Fi (or plug it in) and try again."
  exit 2
fi
echo "Building for ${device_name}…"

# The audio engine and hands-free's stream are Voice Operator's iOS SDK, a
# local Swift package the project references by relative path:
# ../../../../voiceop/sdk/VoiceOperatorKit — a voiceop checkout beside this
# repo. Not fingerprinted by native-version.mjs: a change there alone does not
# mark the installed app as behind.
#
# Built against the SDK rather than a destination:a destination makes Xcode
# want the whole iOS platform component (simulators included) downloaded first.
# Automatic signing registers the paired phone with the team if it is new.
# A previous run's signed app must not pass for this one's.
rm -rf "$here/build/Release-iphoneos"
xcodebuild \
  -project "$here/SpacetermMobile.xcodeproj" \
  -target SpacetermMobile \
  -sdk iphoneos \
  -configuration Release \
  -allowProvisioningUpdates \
  -allowProvisioningDeviceRegistration \
  -xcconfig "$config" \
  SYMROOT="$here/build" \
  SPACETERM_URLS="$urls" \
  SPACETERM_NATIVE_VERSION="$native_version" \
  "${version_settings[@]}" \
  build | grep -E "error:|BUILD (SUCCEEDED|FAILED)" || true

app="$here/build/Release-iphoneos/SpacetermMobile.app"
codesign --verify "$app" 2>/dev/null || { echo "Build or signing failed; see the errors above."; exit 1; }

echo "Installing…"
xcrun devicectl device install app --device "$device_id" "$app" >/dev/null
if launch_output="$(xcrun devicectl device process launch --device "$device_id" --terminate-existing "$bundle_id" 2>&1)"; then
  echo "Spaceterm is running on ${device_name}."
elif echo "$launch_output" | grep -q "Locked"; then
  echo "Installed on ${device_name}. It is locked, so the app could not be opened — it is there next time you unlock."
else
  echo "$launch_output" | tail -5
  exit 1
fi
