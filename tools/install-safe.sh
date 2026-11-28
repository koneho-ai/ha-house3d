#!/bin/sh
# install-safe.sh — safe replacement for tools/install.sh (koneho-ai/ha-house3d fork)
#
# Builds the House 3D web app and copies it into Home Assistant's
# /config/www/<name> (served as /local/<name>/).
#
#   tools/install-safe.sh [--dry-run] [--yes] [--allow-root] <target>
#
# Target forms (only these two):
#   local mounted folder:  tools/install-safe.sh /Volumes/config/www/house3d
#   SSH destination:       tools/install-safe.sh hassio@homeassistant.local:/config/www/house3d
#
# What this script deliberately does NOT do (per the 2026-11-28 security review):
#   - It does NOT install the photo pipeline worker (tools/pipeline/*).
#   - It does NOT install or set up the TV colour watcher / ADB (tools/onn/*,
#     tools/tv_setup.py). We are not using the TV watcher.
#   - It does NOT run tools/setup_dashboard.py. That is a separate, token-bearing
#     step; run it yourself after this install, once its require_admin fix is in.
#   - It does NOT use root@ by default. The HA Advanced SSH add-on user is
#     `hassio`, not root. root@ is refused unless you pass --allow-root.
#
# Safety fixes vs the upstream install.sh (review H3, M8, M9):
#   - Target is validated BEFORE anything destructive runs: SSH dirs must match
#     ^/config/www/[A-Za-z0-9._-]+$ exactly; local dirs must be .../www/<name>.
#     /, /config and /config/www are always refused, as is any ".." component.
#   - No remote shell-string interpolation of an unescaped path. Every remote
#     path goes through sq() (single-quote escaping).
#   - Atomic staging on BOTH branches: copy to <target>.new, then move the old
#     install aside to <target>.prev and mv <target>.new into place. An
#     interrupted copy never leaves a half-installed dashboard, and the
#     previous install is kept as <target>.prev for rollback.
#   - Confirmation: prints the exact host/directory that will be replaced and
#     asks before doing it, unless --yes is given. --dry-run prints the plan
#     and changes nothing (and does not build).
#   - Build output is checked: dist/index.html must exist and must reference
#     a hashed assets/index-<hash>.js. If the hash cannot be found the script
#     fails loudly instead of silently shipping a stale ?v=1 URL.
#
# Build note: `npm ci` runs dependency install scripts (esbuild needs its
# postinstall to place its platform binary). Build in a disposable
# VM/container, not on a machine holding HA credentials, and review
# package-lock.json changes before building. This script never touches
# credentials and never reads HASS_TOKEN.
set -eu

DRY_RUN=0
YES=0
ALLOW_ROOT=0

usage() {
    echo "usage: $0 [--dry-run] [--yes] [--allow-root] <target>" >&2
    echo "  target: /path/to/www/<name>  OR  user@host:/config/www/<name>" >&2
    exit 2
}

while [ $# -gt 0 ]; do
    case "$1" in
        --dry-run) DRY_RUN=1 ;;
        --yes) YES=1 ;;
        --allow-root) ALLOW_ROOT=1 ;;
        -h|--help) usage ;;
        --*) echo "unknown option: $1" >&2; usage ;;
        *) break ;;
    esac
    shift
done
[ $# -eq 1 ] || usage
TARGET="$1"

# --- validation -------------------------------------------------------------
# A safe install name: letters, digits, dot, underscore, hyphen. No slash,
# no "..", no spaces, no shell metacharacters.
valid_name() {
    case "$1" in
        ''|*/*|*..*|.*) return 1 ;;
    esac
    case "$1" in
        *[!A-Za-z0-9._-]*) return 1 ;;
    esac
    return 0
}

# Single-quote a string for safe interpolation into a remote shell command.
# '  ->  '\''   (close quote, escaped quote, reopen quote)
sq() {
    printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

case "$TARGET" in
    *:*)
        # SSH form: user@host:/config/www/<name>
        HOST="${TARGET%%:*}"
        DIR="${TARGET#*:}"
        case "$HOST" in
            *@*) USER="${HOST%%@*}"; HOSTNAME="${HOST#*@}" ;;
            *) echo "SSH target must be user@host:/config/www/<name>" >&2; exit 2 ;;
        esac
        [ -n "$USER" ] && [ -n "$HOSTNAME" ] || { echo "SSH target must be user@host:/config/www/<name>" >&2; exit 2; }
        case "$HOSTNAME" in
            *[!A-Za-z0-9.-]*|*..*) echo "bad hostname: $HOSTNAME" >&2; exit 2 ;;
        esac
        NAME="${DIR#/config/www/}"
        case "$DIR" in
            /config/www/*) ;;
            *) echo "refusing SSH dir '$DIR': must be /config/www/<name>" >&2; exit 2 ;;
        esac
        valid_name "$NAME" || { echo "refusing SSH dir '$DIR': bad name '$NAME'" >&2; exit 2; }
        if [ "$USER" = "root" ] && [ "$ALLOW_ROOT" -eq 0 ]; then
            echo "refusing root@$HOSTNAME: use the HA SSH user (hassio), not root." >&2
            echo "If you really mean root, re-run with --allow-root." >&2
            exit 2
        fi
        MODE=ssh
        ;;
    *)
        # Local form: .../www/<name>
        case "$TARGET" in
            */www/*) ;;
            *) echo "refusing local target '$TARGET': must be .../www/<name>" >&2; exit 2 ;;
        esac
        NAME="${TARGET##*/}"
        PARENT="${TARGET%/*}"
        case "$PARENT" in
            */www) ;;
            *) echo "refusing local target '$TARGET': parent must be a www/ directory" >&2; exit 2 ;;
        esac
        case "$TARGET" in
            *..*) echo "refusing local target '$TARGET': '..' not allowed" >&2; exit 2 ;;
        esac
        valid_name "$NAME" || { echo "refusing local target '$TARGET': bad name '$NAME'" >&2; exit 2; }
        DIR="$TARGET"
        MODE=local
        ;;
esac

# --- plan / confirmation ----------------------------------------------------
if [ "$MODE" = ssh ]; then
    echo "Will install House 3D to:"
    echo "  host:      $HOSTNAME  (as $USER)"
    echo "  directory: $DIR"
    echo "  served as: /local/$NAME/"
else
    echo "Will install House 3D to:"
    echo "  directory: $DIR"
    echo "  served as: /local/$NAME/"
fi
echo "  staging:   $DIR.new  (old install kept as $DIR.prev for rollback)"
echo "  NOT installed by this script: photo pipeline worker, TV watcher / ADB"

if [ "$DRY_RUN" -eq 1 ]; then
    echo "Dry run only — nothing built, copied or deleted."
    exit 0
fi

if [ "$YES" -eq 0 ]; then
    printf "Replace %s ? [y/N] " "$DIR"
    read -r REPLY || REPLY=""
    case "$REPLY" in
        y|Y|yes|YES) ;;
        *) echo "Aborted — nothing changed."; exit 1 ;;
    esac
fi

# --- build ------------------------------------------------------------------
cd "$(dirname "$0")/../web"
npm ci --no-audit --no-fund
npm run build
[ -f dist/index.html ] || { echo "build failed: dist/index.html missing" >&2; exit 1; }
case "$(cat dist/index.html)" in
    *assets/index-*.js*) ;;
    *) echo "build failed: no hashed assets/index-<hash>.js in dist/index.html" >&2; exit 1 ;;
esac

# --- deploy (staged, atomic swap, old kept as .prev) -------------------------
if [ "$MODE" = ssh ]; then
    QDIR=$(sq "$DIR")
    QNEW=$(sq "$DIR.new")
    QPREV=$(sq "$DIR.prev")
    ssh "$HOST" "rm -rf -- $QNEW && mkdir -p -- $QNEW"
    scp -rq dist/. "$HOST:$DIR.new/"
    ssh "$HOST" "set -eu; if [ -e $QDIR ]; then rm -rf -- $QPREV; mv -- $QDIR $QPREV; fi; mv -- $QNEW $QDIR"
else
    rm -rf -- "$DIR.new"
    mkdir -p -- "$DIR.new"
    cp -R dist/. "$DIR.new/"
    if [ -e "$DIR" ]; then
        rm -rf -- "$DIR.prev"
        mv -- "$DIR" "$DIR.prev"
    fi
    mv -- "$DIR.new" "$DIR"
fi

echo "Installed into $TARGET."
echo "Previous install (if any) is at $DIR.prev — delete it once you have checked the new dashboard."
echo "Next step (separate, token-bearing): run tools/setup_dashboard.py to create or refresh the dashboard."
