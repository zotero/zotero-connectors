#!/bin/bash -e

# Copyright (c) 2012  Zotero
#                     Center for History and New Media
#                     George Mason University, Fairfax, Virginia, USA
#                     http://zotero.org
# 
# This program is free software: you can redistribute it and/or modify
# it under the terms of the GNU Affero General Public License as published by
# the Free Software Foundation, either version 3 of the License, or
# (at your option) any later version.
# 
# This program is distributed in the hope that it will be useful,
# but WITHOUT ANY WARRANTY; without even the implied warranty of
# MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
# GNU General Public License for more details.
# 
# You should have received a copy of the GNU Affero General Public License
# along with this program.  If not, see <http://www.gnu.org/licenses/>.

CWD="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
case "$(uname -s)" in
   CYGWIN*) IS_CYGWIN=1 ;;
esac
if [ -f "$CWD/config.sh" ]; then
	. "$CWD/config.sh"
fi

function usage {
	cat >&2 <<DONE
Usage: $0 [-p PLATFORMS] [-v VERSION] [-d]
Options
 -p PLATFORMS        platform(s) (b=browserExt; the only platform)
 -v VERSION          use version VERSION
 -d                  build for debugging (enable translator tester, don't minify)

rsvg-convert is required

brew install librsvg
sudo apt install librsvg2-bin
DONE
	exit 1
}

BUILD_BROWSER_EXT=0
while getopts "hp:v:d" opt; do
	case $opt in
		h)
			usage
			;;
		p)
			for i in `seq 0 1 $((${#OPTARG}-1))`
			do
				case ${OPTARG:i:1} in
					b) BUILD_BROWSER_EXT=1;;
					*)
						echo "$0: Invalid platform option ${OPTARG:i:1}"
						usage
						;;
				esac
			done
			;;
		v)
			VERSION="$OPTARG"
			;;
		d)
			DEBUG=1
			;;
		*)
			usage
			;;
	esac
	shift $((OPTIND-1)); OPTIND=1
done

if [ ! -z $1 ]; then
	usage
fi

if [[ ! -z "$TEST_CHROME" ]] || [[ ! -z "$TEST_FX" ]]; then
	BUILD_BROWSER_EXT=1
# Default to building if none specified
elif [[ $BUILD_BROWSER_EXT -eq 0 ]]; then
	BUILD_BROWSER_EXT=1
fi

if [ -z $VERSION ]; then
	VERSION="4.999.0"
fi

if [ -z "$BUILD_DIR" ]; then
	BUILD_DIR="$CWD/build"
	mkdir -p "$BUILD_DIR"
fi

if [ ! -d "$BUILD_DIR" ]; then
	echo "$BUILD_DIR is not a directory"
	exit 1
fi

SRCDIR="$CWD/src"
DISTDIR="$CWD/dist"
LIBDIR="$CWD/lib"
NODE_MODULES_DIR="$CWD/node_modules"
LOG="$CWD/build.log"

EXTENSION_TRANSLATE_DIR="$SRCDIR/translate"
EXTENSION_UTILITIES_DIR="$SRCDIR/utilities"
EXTENSION_SKIN_DIR="$SRCDIR/zotero/chrome/skin/default/zotero"

ITEM_IMAGES="$EXTENSION_SKIN_DIR/item-type/16/light/*2x.svg"
COLLECTION_IMAGES="$EXTENSION_SKIN_DIR/collection-tree/16/light/collection.svg \
		$EXTENSION_SKIN_DIR/collection-tree/16/light/library.svg"
TOOLBAR_IMAGES="`ls $CWD/icons/*.svg $CWD/icons/badged/*.svg | grep -v '@2x'`"
NO_PROGRESS_WINDOW_TOOLBAR_IMAGES="$EXTENSION_SKIN_DIR/16/universal/cross.svg \
	$EXTENSION_SKIN_DIR/16/universal/tick.svg \
	$EXTENSION_SKIN_DIR/16/light/loading.svg \
	$EXTENSION_SKIN_DIR/16/dark/loading.svg"

CONNECTOR_COMMON_IMAGES="$SRCDIR/common/images/*"
IMAGES="$EXTENSION_SKIN_DIR/progress_arcs.png"


LIBS=()
	
if [[ ! -z $DEBUG ]]; then
	LIBS=("${LIBS[@]}" \
		"$NODE_MODULES_DIR/bluebird/js/browser/bluebird.js" \
		"$NODE_MODULES_DIR/chai/chai.js" \
		"$NODE_MODULES_DIR/mocha/mocha.js" \
		"$NODE_MODULES_DIR/mocha/mocha.css" \
		"$NODE_MODULES_DIR/sinon/pkg/sinon.js")
fi

# Remove log file
rm -f "$LOG"

# Remove old build directories
# TODO: Remove 'chrome' line
rm -rf "$BUILD_DIR/browserExt" \
	"$BUILD_DIR/chrome" \
	"$BUILD_DIR/manifestv3" \
	"$BUILD_DIR/firefox" \
	"$BUILD_DIR/safari" \
	"$BUILD_DIR/bookmarklet"

# Make directories if they don't exist
for dir in "$DISTDIR" \
	"$BUILD_DIR/browserExt"; do
	if [ ! -d "$dir" ]; then
		mkdir "$dir"
	fi
done

echo -n "Building connectors..."

# Safari needs an explicit UTF-8 BOM or UTF-8 characters are garbled
function addUTF8BOMToSafariScripts {
	find "$BUILD_DIR/safari" -type f -name '*.js' -print0 | while IFS= read -r -d '' file; do
		if [ "$(head -c 3 "$file" | od -An -tx1 | tr -d ' \n')" != "efbbbf" ]; then
			tmp="$(mktemp)"
			printf '\357\273\277' > "$tmp"
			cat "$file" >> "$tmp"
			mv "$tmp" "$file"
		fi
	done
}

function copyResources {
	browser="$1"
	browser_builddir="$BUILD_DIR/$browser"
	browser_srcdir="$SRCDIR/$browser"
	
	cp COPYING "$browser_builddir/"
	
	# Copy common files
	rsync -r --exclude '.*' "$SRCDIR/common/" "$browser_builddir/"
	
	# Copy browser-specific files
	rsync -r --exclude '.*' --exclude ui/tree "$browser_srcdir/" "$browser_builddir/"
	
	# Set version
	perl -pi -e 's/^(\s*this.version\s*=\s*)"[^"]*"/$1"'"$VERSION"'"/' "$browser_builddir/zotero.js"
	
	# Copy translation pieces
	cp -r "$EXTENSION_TRANSLATE_DIR/src" "$browser_builddir/translate"
	cp -r "$EXTENSION_UTILITIES_DIR" "$browser_builddir/utilities"

	# Copy google docs integration code
	cp -r "$SRCDIR/zotero-google-docs-integration/src/connector" \
		 "$browser_builddir/zotero-google-docs-integration"
	cp -r "$SRCDIR/zotero-google-docs-integration/package.json" \
		 "$browser_builddir/zotero-google-docs-integration"
		 
	# Copy locales
	mkdir -p "$browser_builddir/_locales/en"
	# Get English strings from this repo
	cp "$SRCDIR/messages.json" "$browser_builddir/_locales/en"
	# And other locales from the Zotero submodule
	pushd "$SRCDIR/zotero/chrome/locale" > /dev/null
	for code in ?? ??-??; do
		if [ $code = 'en-US' ]; then
			continue
		fi
		
		lang=${code:0:2}
		# Keep in sync with i18n.js in Safari connector
		if [[ $code = 'pt-PT' ]] || [[ $code = 'zh-TW' ]]; then
			target_dir="$browser_builddir/_locales/$code"
			
		else
			target_dir="$browser_builddir/_locales/$lang"
		fi
		
		if [ -f $code/zotero/connector.json ]; then
			mkdir -p $target_dir
			cp $code/zotero/connector.json "$target_dir/messages.json"
		fi
	done
	popd > /dev/null
	
	# Copy node_modules libs
	mkdir "$browser_builddir/lib"
	
	if [ ${#LIBS[@]} -gt 0 ]; then
		cp "${LIBS[@]}" "$browser_builddir/lib"
	fi
	# TODO: Allow renaming to be specified in library list above
	cp "$NODE_MODULES_DIR/react/umd/react.production.min.js" "$browser_builddir/lib/react.js"
	cp "$NODE_MODULES_DIR/react-dom/umd/react-dom.production.min.js" "$browser_builddir/lib/react-dom.js"
	cp "$NODE_MODULES_DIR/prop-types/prop-types.min.js" "$browser_builddir/lib/prop-types.js"
	cp "$NODE_MODULES_DIR/dompurify/dist/purify.min.js" "$browser_builddir/lib/dompurify.js"
	cp "$NODE_MODULES_DIR/react-dom-factories/index.js" "$browser_builddir/lib/react-dom-factories.js"
	
	# Remove .jsx files - we'll deal with those in gulp
	find "$browser_builddir" -type f -name "*.jsx" -delete
	
	# Delete other non-deployed files
	find "$browser_builddir" -type f -name ".git*" -delete
	rm -rf "$browser_builddir/utilities/.github"
	rm -rf "$browser_builddir/utilities/test"
	for i in 'package.json' 'package-lock.json' 'COPYING' 'README.md' 'resource/README.md' 'resource/schema/'; do
		rm -r "$browser_builddir/utilities/$i"
	done
	
	# Copy the prebuilt SingleFile Core bundles. Use scripts/update-single-file to update them.
	mkdir -p "$browser_builddir/lib/SingleFile"
	cp "$LIBDIR/SingleFile/single-file-bootstrap.js" \
	  "$LIBDIR/SingleFile/single-file-hooks-frames.js" \
	  "$LIBDIR/SingleFile/single-file.js" \
		"$browser_builddir/lib/SingleFile"
	# Copy SingleFile config object from client code
	cp "$SRCDIR/zotero/chrome/content/zotero/xpcom/singlefile.js" "$browser_builddir/singlefile-config.js"
	
	if [ ! -z $DEBUG ]; then
		cp "$EXTENSION_TRANSLATE_DIR/testTranslators/"*.mjs "$browser_builddir/tools/testTranslators"
	else
		rm -rf "$browser_builddir/tools"
	fi
}

# Browser action (toolbar) icons must be raster images, so render them from SVG.
# Naming scheme, for each icon NAME:
#   images/toolbar/NAME@16.png - 16px
#   images/toolbar/NAME.png    - 32px
#   images/toolbar/NAME@48.png - 48px
# and the same with NAME-dark for dark mode (e.g., images/toolbar/NAME-dark@16.png).
# Icons without a separate dark version use the light version for both.
# Code refers to an icon by its unsuffixed 32px path (e.g. what
# Zotero.ItemTypes.getImageSrc() returns in the background page), and
# getToolbarIconPaths() in background.js derives the @16/@48 and -dark paths from it.
function makeToolbarIcons {
	local icon_dir="$1/images/toolbar"
	mkdir -p "$icon_dir"
	
	if ! command -v rsvg-convert &> /dev/null; then
		echo ""
		echo "rsvg-convert is not available"
		usage
	fi
	
	local style_file=`mktemp`
	for f in $COLLECTION_IMAGES $TOOLBAR_IMAGES $NO_PROGRESS_WINDOW_TOOLBAR_IMAGES; do
		# Use the @2x version, if there is one, for the larger sizes
		local f_2x="${f/.svg/@2x.svg}"
		if [ ! -f "$f_2x" ]; then
			f_2x="$f"
		fi
		
		# The universal tick and cross icons use context-fill, so give them a color
		local name=`basename "$f" .svg`
		local dir=`dirname "$f"`
		if [ "`basename "$dir"`" == "dark" ]; then
			name="$name-dark"
		fi
		local style_opt=""
		if [ "$name" == "tick" ]; then
			echo 'path { fill: #39bf68; }' > "$style_file"
			style_opt="-s $style_file"
		elif [ "$name" == "cross" ]; then
			echo 'path { fill: #db2c3a; }' > "$style_file"
			style_opt="-s $style_file"
		fi
		
		rsvg-convert "$f" -w 16 -h 16 $style_opt -o "$icon_dir/$name@16.png" \
			&& rsvg-convert "$f_2x" -w 32 -h 32 $style_opt -o "$icon_dir/$name.png" \
			&& rsvg-convert "$f_2x" -w 48 -h 48 $style_opt -o "$icon_dir/$name@48.png" \
			|| { rm -f "$style_file"; echo "Failed to render toolbar icon $f"; exit 1; }
	done
	rm -f "$style_file"
	
	for f in "$icon_dir"/*.png; do
		local name=`basename "$f" .png`
		if [[ "$name" == *-dark || "$name" == *-dark@* ]]; then
			continue
		fi
		local dark_name
		if [[ "$name" == *@* ]]; then
			dark_name="${name%@*}-dark@${name##*@}"
		else
			dark_name="$name-dark"
		fi
		if [ ! -f "$icon_dir/$dark_name.png" ]; then
			cp "$f" "$icon_dir/$dark_name.png"
		fi
	done
}

if [[ $BUILD_BROWSER_EXT == 1 ]]; then
	# Copy images for Chrome
	rm -rf "$BUILD_DIR/browserExt/images"
	mkdir "$BUILD_DIR/browserExt/images"
	cp -r $ITEM_IMAGES $COLLECTION_IMAGES $CONNECTOR_COMMON_IMAGES $IMAGES "$BUILD_DIR/browserExt/images"
	cp "$CWD/icons/Icon-16.png" "$CWD/icons/Icon-32.png" "$CWD/icons/Icon-64.png" "$CWD/icons/Icon-128.png" "$BUILD_DIR/browserExt"
	
	makeToolbarIcons "$BUILD_DIR/browserExt"
	copyResources 'browserExt'
fi

# Make separate Manifest v3, Firefox, and Safari WebExtension directories
if [[ $BUILD_BROWSER_EXT == 1 ]]; then
	rsync -a $BUILD_DIR/browserExt/ $BUILD_DIR/manifestv3/
	rsync -a $BUILD_DIR/browserExt/ $BUILD_DIR/safari/
	rsync -r "$SRCDIR/safari/" "$BUILD_DIR/safari/"
	mv $BUILD_DIR/browserExt $BUILD_DIR/firefox
fi

if [[ $BUILD_BROWSER_EXT == 1 ]]; then
	npx gulp -v >/dev/null 2>&1 || { echo >&2 "gulp not found -- aborting"; exit 1; }

	# Update scripts
	if [ ! -z $DEBUG ]; then
		npx gulp process-custom-scripts --connector-version "$VERSION" > "$LOG" 2>&1
	else
		npx gulp process-custom-scripts --connector-version "$VERSION" -p > "$LOG" 2>&1
	fi
fi

if [[ $BUILD_BROWSER_EXT == 1 ]]; then
	# Remove MV3 manifest file
	rm "$BUILD_DIR/manifestv3/manifest-v3.json"
	rm "$BUILD_DIR/firefox/manifest-v3.json"
	rm "$BUILD_DIR/safari/manifest-v3.json"
	
	# Chrome modifications
	
	# Remove the 'applications' property used by Firefox from the manifest
	pushd $BUILD_DIR/manifestv3 > /dev/null
	cat manifest.json | jq '. |= del(.applications)' > manifest.json-tmp
	mv manifest.json-tmp manifest.json
	popd > /dev/null
	
	# Safari WebExtension modifications
	#
	# Safari is built from the MV2 (Firefox-style) manifest with a background page, since
	# Safari WebExtensions don't support the MV3 offscreen-document API the Chromium build relies on.

	# Remove the 'applications' property used by Firefox from the manifest, and register the static
	# declarativeNetRequest ruleset used for URL-matchable imports. Safari doesn't support
	# RuleCondition.responseHeaders, so it can't use DNR for content-type-based interception.
	# Safari requires declarativeNetRequestWithHostAccess (not plain declarativeNetRequest) for DNR
	# redirect actions (since Safari 16.4).
	#
	# Require Safari 18.4, the first version that can load Developer ID-signed web extensions.
	# Older Safari blocks the extension at the code-signing layer before reading the manifest,
	# so this is for accurate messaging rather than gating.
	pushd $BUILD_DIR/safari > /dev/null
	cat manifest.json | jq '. |= del(.applications) | .declarative_net_request = {"rule_resources":[{"id":"styleIntercept","enabled":false,"path":"styleInterceptRules.json"}]} | .permissions += ["declarativeNetRequestWithHostAccess"] | .browser_specific_settings = {"safari":{"strict_min_version":"18.4"}}' > manifest.json-tmp
	mv manifest.json-tmp manifest.json
	popd > /dev/null

	addUTF8BOMToSafariScripts
fi

# TODO: Would be better to skip these in gulpfile.js for non-debug builds and remove them in
# copyResources instead
if [ -z $DEBUG ]; then
	rm -rf "$BUILD_DIR/manifestv3/test"
	rm -rf "$BUILD_DIR/firefox/test"
	rm -rf "$BUILD_DIR/safari/test"
fi

echo "done"
