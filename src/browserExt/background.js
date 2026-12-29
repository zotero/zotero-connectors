/*
    ***** BEGIN LICENSE BLOCK *****
    
    Copyright © 2009-2012 Center for History and New Media
                          George Mason University, Fairfax, Virginia, USA
                          http://zotero.org
    
    This file is part of Zotero.
    
    Zotero is free software: you can redistribute it and/or modify
    it under the terms of the GNU Affero General Public License as published by
    the Free Software Foundation, either version 3 of the License, or
    (at your option) any later version.
    
    Zotero is distributed in the hope that it will be useful,
    but WITHOUT ANY WARRANTY; without even the implied warranty of
    MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
    GNU Affero General Public License for more details.
    
    You should have received a copy of the GNU Affero General Public License
    along with Zotero.  If not, see <http://www.gnu.org/licenses/>.
    
    ***** END LICENSE BLOCK *****
*/

if (!Zotero.isManifestV3) {
	browser.action = browser.browserAction;
}

Zotero.Connector_Browser = new function() {
	var _tabInfo = {};
	var _tabInjections = {};
	var _incompatibleVersionMessageShown;
	var _injectTranslationScripts = [
		/*INJECT SCRIPTS*/
	];
	// Default: February 1, 2053 (so we don't have to deal with this when developing)
	var _betaBuildExpiration = new Date(2053, 0, 1, 0, 0, 0);
	var _isBetaBuildBeyondExpiration = false;
	this._tabInfo = _tabInfo;
	let buttonContext = ['browser_action'];
	// Whether the browser is in dark mode, in which case toolbar icons use their dark variants
	let _darkToolbar = false;
	
	// Set true for long-running tasks like a Google Docs integration HTTP request to Zotero
	// where MV3 otherwise would kill the service worker and break the integration session
	// requiring a Zotero restart
	this._keepServiceWorkerAlive = 0;
	
	this.shouldKeepServiceWorkerAlive = () => this._keepServiceWorkerAlive;
	// Parallel async functions may call this, so we use a counter to make sure
	// one keep-alive function finishing does not kill the service worker for other
	// still-running functions
	this.setKeepServiceWorkerAlive = (val) => {
		this._keepServiceWorkerAlive += val ? 1 : -1;
		if (this._keepServiceWorkerAlive < 0 && !this._keepServiceWorkerAliveNegativeLogged) {
			this._keepServiceWorkerAliveNegativeLogged = true;
			Zotero.logError(new Error(`Keep-alive counter is negative (${this._keepServiceWorkerAlive}). `
				+ `setKeepServiceWorkerAlive(false) called more times than setKeepServiceWorkerAlive(true)`));
		}
	};
	
	this.init = async function() {
		await Zotero.TranslateHostFrameManager.init();
		if (Zotero.isManifestV3) {
			if (Zotero.isChromium) {
				// Chrome recently stopped displaying context menus on button right-click
				// with 'browser_action' as context. It's supposed to work, so maybe a bug
				// in Chrome, but let's fix it on our side. Firefox, meanwhile, throws if 'action'
				// is included in the context list.
				buttonContext.push('action');
			}
			this._tabInfo = _tabInfo = await Zotero.Utilities.Connector.createMV3PersistentObject('tabInfo', {ignoreKeys: ['selectCallback']});
			setInterval(async () => {
				let tabs = await browser.tabs.query({});
				for (let tab of tabs) {
					// Remove cached tabInfo for tabs that are no longer open every 15 minutes
					if (!(tab.id in _tabInfo)) {
						_clearInfoForTab(tab.id)
					}
				}
			}, 15 * 60e3);
			this.isDev = (await browser.management.getSelf()).installType === 'development';
			_isBetaBuildBeyondExpiration = this.isDev && new Date > _betaBuildExpiration;
		}
		await _initColorScheme();
	}
	
	/**
	 * Background pages watch prefers-color-scheme directly. The MV3 service worker doesn't have
	 * matchMedia(), so content scripts report the color scheme via onColorSchemeChange(), and the
	 * last reported value is kept in session storage for when the service worker restarts.
	 */
	async function _initColorScheme() {
		if (typeof self.matchMedia == 'function') {
			let mediaQuery = self.matchMedia('(prefers-color-scheme: dark)');
			_darkToolbar = mediaQuery.matches;
			mediaQuery.addEventListener('change', (event) => {
				Zotero.Connector_Browser.onColorSchemeChange(event.matches);
			});
		}
		else if (Zotero.isManifestV3) {
			let { darkToolbar } = await browser.storage.session.get({ darkToolbar: false });
			_darkToolbar = darkToolbar;
		}
		_setDefaultIcon();
	}
	
	/**
	 * Called when the browser switches between light and dark mode
	 *
	 * @param {Boolean} dark
	 * @param {Object} [tab] - The tab whose content script reported the change
	 */
	this.onColorSchemeChange = async function (dark, tab) {
		// Incognito pages can report a different color scheme from regular pages
		if (tab && tab.incognito) return;
		dark = !!dark;
		if (dark === _darkToolbar) return;
		Zotero.debug(`Connector_Browser: Switching to ${dark ? 'dark' : 'light'} toolbar icons`);
		_darkToolbar = dark;
		if (Zotero.isManifestV3) {
			browser.storage.session.set({ darkToolbar: dark });
		}
		_setDefaultIcon();
		await Zotero.initDeferred.promise;
		
		// Icons of inactive tabs are updated when the tabs are activated. Update the current
		// window's tab last, since it also determines the context menu.
		let [currentTab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
		let tabs = await browser.tabs.query({ active: true });
		if (currentTab) {
			tabs = tabs.filter(tab => tab.id != currentTab.id);
			tabs.push(currentTab);
		}
		for (let tab of tabs) {
			await this._updateExtensionUI(tab);
		}
	};
	
	/**
	 * Set the icon for tabs without their own icon, matching default_icon in the manifest
	 */
	function _setDefaultIcon() {
		browser.action.setIcon({
			path: getToolbarIconPaths(Zotero.isSafari ? "images/toolbar/z.png" : "images/toolbar/webpage-gray.png")
		});
	}
	
	this._getNewTabInfo = function() {
		return {
			url: null,
			translators: null,
			selectCallback: null,
			frameChecked: false,
			isPDF: false,
			uninjectable: false,
			instanceID: null
		}
	}

	/**
	 * Resets and returns a mutable tabInfo object for a given tab
	 * @param tabId
	 * @returns {Object}
	 */
	 this.resetTabInfo = function (tabId) {
		Zotero.ProgressWindowPopup?.clearSession(tabId);
		_tabInfo[tabId] = this._getNewTabInfo();
		return _tabInfo[tabId];
	}

	/**
	 * Returns a mutable tabInfo object for a given tab
	 * @param tabId
	 * @returns {Object}
	 */
	this.getTabInfo = function(tabId) {
		if (_tabInfo[tabId]) return _tabInfo[tabId];
		return this.resetTabInfo(tabId);
	}

	/**
	 * Gets cookies from the store associated with a tab.
	 * 
	 * In Safari, the default cookie store may differ from the store used by browser tabs,
	 * so it must be resolved at runtime.
	 * 
	 * In Firefox First Party Isolation requires additional properties to correctly return
	 * only the relevant cookies
	 * 
	 * If no tab is provided, the active tab in the current window is used.
	 *
	 * @param {Object} details
	 * @param {browser.tabs.Tab} tab
	 * @return {Promise<browser.cookies.Cookie[]>}
	 */
	this.getAllCookies = async function(details, tab=null) {
		if (!Zotero.isFirefox && !Zotero.isSafari) {
			return browser.cookies.getAll(details);
		}
		
		if (Zotero.isSafari && details.storeId) {
			return browser.cookies.getAll(details);
		}
		
		details = {...details};
		
		if (tab == null) {
			let tabs = await browser.tabs.query({active: true, currentWindow: true});
			tab = tabs[0];
		}

		if (Zotero.isFirefox) {
			if (tab.cookieStoreId) {
				details.storeId = tab.cookieStoreId;
			}
		}
		else {
			let stores = await browser.cookies.getAllCookieStores();
			let store = stores.find(store => store.tabIds.includes(tab.id))
				|| stores.find(store => store.tabIds.length)
				|| stores[0];
			if (store) {
				details.storeId = store.id;
			}
		}
		
		if (Zotero.isFirefox && !details.hasOwnProperty('firstPartyDomain')) {
			try {
				return await browser.cookies.getAll(details);
			}
			catch (_) {
				// Throws if First-Party Isolation is enabled. We have to set a 
				// firstPartyDomain property that makes sense.
				let hostname;
				try {
					hostname = new URL(tab.url).hostname;
				}
				catch (error) {
					// Tab url doesn't have a hostname that parses
					// so we return empty cookies
					Zotero.logError(error);
					return [];
				}

				let cookies = await browser.cookies.getAll({
					...details,
					firstPartyDomain: null,
				});
				let firstPartyDomain = cookies
					.map(cookie => cookie.firstPartyDomain)
					.filter(domain => domain
						&& (hostname === domain || hostname.endsWith(`.${domain}`)))
					.sort((a, b) => b.length - a.length)[0];
				if (!firstPartyDomain) return [];
				
				return browser.cookies.getAll({
					...details,
					firstPartyDomain,
				});
			}
		}

		return browser.cookies.getAll(details);
	}

	this.executeScript = function(tabId, details) {
		if (Zotero.isManifestV3) {
			if (details.hasOwnProperty('code')) {
				Zotero.logError(`Attempting to inject script in MV3 with code string: ${details.code}`);
				return;
			}
			delete details.runAt;
			if (details.hasOwnProperty('file')) {
				details.files = [details.file];
				delete details.file;
			}
			if (!details.hasOwnProperty('target')) details.target = {};
			details.target.tabId = tabId;
			if (details.hasOwnProperty('frameId')) {
				details.target.frameIds = [details.frameId];
				delete details.frameId;
			}
			delete details.runAt;
			let executeScript = chrome ? chrome.scripting.executeScript : browser.scripting.executeScript;
			return executeScript(details);
		}
		else {
			return browser.tabs.executeScript(tabId, details);
		}
	};
	
	/**
	 * Called when translators are available for a given page
	 */
	this.onTranslators = function(translators, instanceID, contentType, tab, frameId) {
		_enableForTab(tab.id);
		let tabInfo = this.getTabInfo(tab.id);

		let existingTranslators = tabInfo.translators;
		// If translators already exist for tab we need to figure out if the new translators
		// are more important/higher priority
		if (existingTranslators) {
			if (!translators.length) return;
			
			if (existingTranslators.length) {
				let existingTranslatorsHaveHigherPriority = existingTranslators[0].priority < translators[0].priority;
				if (existingTranslatorsHaveHigherPriority) return;
				
				let priorityEqual = translators[0].priority == existingTranslators[0].priority;
				let newTranslatorsAreFromTopFrame = frameId == 0;
				if (priorityEqual && !newTranslatorsAreFromTopFrame) return;
			}	
		}
		
		var isPDF = contentType == 'application/pdf';
		_tabInfo[tab.id] = Object.assign(_tabInfo[tab.id] || {}, {translators, instanceID, isPDF});
		
		Zotero.Connector_Browser._updateExtensionUI(tab);
	}

	/**
	 * If there's a frame with a PDF mimeType this gets invoked
	 * @param frameURL
	 * @param tabId
	 */
	this.onPDFFrame = function(frameURL, frameId, tabId) {
		let tabInfo = this.getTabInfo(tabId);
		if (tabInfo.translators && tabInfo.translators.length) {
			return;
		}
		browser.tabs.get(tabId).then(function(tab) {
			_tabInfo[tab.id] = Object.assign(_tabInfo[tab.id] || {}, {translators: [], isPDF: true, frameId});
			Zotero.Connector_Browser.injectTranslationScripts(tab, frameId, frameURL);
			Zotero.Connector_Browser._updateExtensionUI(tab);
		});
	}
	
	/**
	 * Called to display select items dialog
	 */
	this.onSelect = async function(items, tab) {
		await Zotero.Connector_Browser.openWindow(
			browser.runtime.getURL("itemSelector/itemSelector.html")
				+ "#" + encodeURIComponent(JSON.stringify([tab.id, items])),
			{width: 600, height: 325}, tab
		);
		try {
			Zotero.Connector_Browser.setKeepServiceWorkerAlive(true);
			return await new Promise((resolve) => {
				let tabInfo = this.getTabInfo(tab.id);
				tabInfo.selectCallback = resolve;
			});
		}
		finally {
			Zotero.Connector_Browser.setKeepServiceWorkerAlive(false);
		}
	};
	
	/**
	 * Called when a tab is removed or the URL has changed
	 */
	this.onPageLoad = function(url, tab) {
		if(tab) _updateInfoForTab(tab.id, url);
	}
	
	/**
	 * Called when Zotero goes online or offline
	 * @param [String|Boolean] version - either `false` or version string from X-Zotero-Version header
	 */
	this.onStateChange = function(version) {
		if (version) {
			Zotero.Prefs.set('firstSaveToServer', true);
			// TODO: Enable once 5.0 is out, so that ContentTypeHandlers show an upgradeClient message instead
			parseInt(version) >= 5 && Zotero.ContentTypeHandler.enable();
		} else {
			Zotero.ContentTypeHandler.disable();
		}
	}
	
	this.onTabActivated = function(tab) {
		Zotero.Connector_Browser._updateExtensionUI(tab);
	};
	
	/**
	 * Called if the Zotero Connector version is incompatible with the Zotero client
	 */
	this.onIncompatibleStandaloneVersion = function(connectorVersion, clientVersion) {
		if (_incompatibleVersionMessageShown) return;
		alert(Zotero.getString('browserAction_incompatibleVersion', [
			ZOTERO_CONFIG.CLIENT_NAME,
			connectorVersion,
			clientVersion ? " (" + clientVersion + ")" : ""
		]));
		_incompatibleVersionMessageShown = true;
	}

	this.onZoteroButtonElementClick = function(tab) {
		return _browserAction(tab);
	}
	
	/**
	 * Called if Zotero version is determined to be incompatible with Standalone
	 */
	this.newerVersionRequiredPrompt = function() {
		let clientName = ZOTERO_CONFIG.CLIENT_NAME;
		let url = ZOTERO_CONFIG.CLIENT_DOWNLOAD_URL;
		let pageName = Zotero.getString('progressWindow_error_upgradeClient_latestVersion');
		let pageLink = `<a href="${url}">${pageName}</a>`;
		
		return Zotero.Messaging.sendMessage('confirm', {
			title: Zotero.getString("general_warning"),
			button2Text: "",
			message: Zotero.getString("progressWindow_error_upgradeClient", [clientName, pageLink])
		});
	}

	/**
	 * Checks whether a given frame has any matching translators. Injects translation code
	 * into the first frame on the page or if translators are found.
	 * 
	 * @param tab
	 * @param frameId
	 * @param url - url of the frame
	 */
	this.onFrameLoaded = async function(tab, frameId, url) {
		if (_isDisabledForURL(tab.url) && frameId == 0 || _isDisabledForURL(url)) {
			return;
		}
		Zotero.debug("Connector_Browser: onFrameLoaded for " + tab.url + "; " + url);
		if (frameId == 0) {
			// Injected via the manifest file
			return;
		} else {
			let tabInfo = this.getTabInfo(tab.id);
			if (!tabInfo.frameChecked) {
				// Also in the first frame detected
				// See https://github.com/zotero/zotero-connectors/issues/156
				tabInfo.frameChecked = true;
				return Zotero.Connector_Browser.injectTranslationScripts(tab, frameId, url);
			}
		}
		// Frame url shouldn't ever match the tab url but sometimes it does and causes weird
		// injections. We explicitly ignore it here.
		if (url == tab.url) {
			Zotero.debug(`Ignoring frame ${frameId} with a tab matching url ${tab.url}`);
			return;
		}
		return Zotero.Translators.getWebTranslatorsForLocation(url, tab.url).then(function(translators) {
			if (translators[0].length == 0) {
				Zotero.debug("Not injecting. No translators found for [tab.url, url]: " + tab.url + " , " + url);
				return;
			}
			Zotero.debug(translators[0].length+  " translators found. Injecting into [tab.url, url]: " + tab.url + " , " + url);
			return Zotero.Connector_Browser.injectTranslationScripts(tab, frameId, url);
		});
	};
		
	this.isIncognito = function(tab) {
		return tab.incognito;
	}

	this.isTabFocused = function(tab) {
		return tab.active;
	}
	
	/**
	 * Checks whether translation scripts are already injected into a frame and if not - injects
	 * @param tab {Object}
	 * @param [frameId=0] {Number} Defaults to top frame
	 * @param [url=null] {String} URL of the frame being injected
	 * @returns {Promise} A promise that resolves when all scripts have been injected
	 */
	this.injectTranslationScripts = async function(tab, frameId=0, url=null) {
		// Prevent triggering multiple times
		let key = tab.id+'-'+frameId;
		let deferred = this.injectTranslationScripts[key];
		if (deferred) {
			Zotero.debug(`Translation Inject: Script injection already in progress for ${key}`);
			return deferred.promise;
		}
		deferred = Zotero.Promise.defer();
		this.injectTranslationScripts[key] = deferred;

		try {
			let response = await Zotero.Messaging.sendMessage('ping', null, tab, frameId)
			if (response && frameId == 0) return deferred.resolve();
			url = url ? `${url} - ${tab.url}` : tab.url
			Zotero.debug(`Injecting translation scripts into ${frameId} ${url}`);
			return await Zotero.Connector_Browser.injectScripts(_injectTranslationScripts, tab, frameId);
		} catch (e) {
			Zotero.debug(`Translation Inject: Script injection rejected ${key}`);
			Zotero.debug(e.message);
		} finally {
			delete Zotero.Connector_Browser.injectTranslationScripts[key];
		}
	};
	
	this.INJECTION_TIMEOUT = 10000;

	/**
	 * Injects custom scripts
	 * 
	 * @param scripts {Object[]} array of scripts to inject
	 * @param tab {Object}
	 * @param [frameId=0] {Number] Defaults to top frame
	 * @returns {Promise} A promise that resolves when all scripts have been injected
	 */
	this.injectScripts = async function(scripts, tab, frameId=0) {
		function* injectScripts() {
			if (! Array.isArray(scripts)) scripts = [scripts];
			// Make sure we're not changing the original list
			scripts = Array.from(scripts);
			Zotero.debug(`Inject: Injecting scripts into ${frameId} - ${tab.url} : ${scripts.join(', ')}`);
			
			for (let script of scripts) {
				// Firefox returns an error for unstructured data being returned from scripts
				// We are forced to catch these, even though when sometimes they may be legit errors
				yield Zotero.Connector_Browser.executeScript(tab.id, {file: script, frameId, runAt: 'document_end'})
					.catch(() => undefined);
			}
			
			// Send a ready message to confirm successful injection
			let readyMsg = `ready${Date.now()}`;
			if (Zotero.isManifestV3) {
				yield Zotero.Connector_Browser.executeScript(tab.id, {
					frameId,
					args: [readyMsg],
					func: (readyMsg) => {
						browser.runtime.onMessage.addListener(function awaitReady(request) {
							if (request == readyMsg) {
								browser.runtime.onMessage.removeListener(awaitReady);
								return Promise.resolve(true);
							}
						});
					}
				})
			} else {
				yield browser.tabs.executeScript(tab.id, {
					code: `browser.runtime.onMessage.addListener(function awaitReady(request) {
					if (request == '${readyMsg}') {
						browser.runtime.onMessage.removeListener(awaitReady);
						return Promise.resolve(true);
					}
				})`,
					frameId,
					runAt: 'document_end'
				});	
			}
			
			while (true) {
				try {
					var response = yield browser.tabs.sendMessage(tab.id, readyMsg, {frameId: frameId});
				} catch (e) {}
				if (!response) {
					yield Zotero.Promise.delay(100);
				} else {
					Zotero.debug(`Inject: Complete ${frameId} - ${tab.url}`);
					return true;
				}
			}		
		}
		var timedOut = Zotero.Promise.defer();
		let timeout = setTimeout(function() {
			timedOut.reject(new Error (`Inject: Timed out ${frameId} - ${tab.url} after ${this.INJECTION_TIMEOUT}ms`))
		}.bind(this), this.INJECTION_TIMEOUT);
		
		// Prevent triggering multiple times
		let injections = _tabInjections[tab.id] || (_tabInjections[tab.id] = {});
		let deferred;
		try {
			deferred = injections[frameId];
			if (deferred) {
				Zotero.debug(`Inject: Script injection already in progress for ${frameId} - ${tab.url}`);
				await deferred.promise;
			}
		} catch (e) {}
		deferred = Zotero.Promise.defer();
		injections[frameId] = deferred;
		
		function tabRemovedListener(tabID) {
			if (tabID != tab.id) return;
			deferred.reject(new Error(`Inject: Tab removed mid-injection into ${frameId} - ${tab.url}`))
		}
		browser.tabs.onRemoved.addListener(tabRemovedListener);

		// This is a bit complex, but we need to cut off script injection as soon as we notice an
		// interruption condition, such as a timeout or url change, otherwise we get partial injections
		try {
			var iter = injectScripts();
			var val = iter.next();
			while (true) {
				if (val.done) {
					return val.value;
				}
				if (val.value.then) {
					// Will either throw from the first two, or return from the third one
					let nextVal = await Promise.race([
						timedOut.promise,
						deferred.promise,
						val.value
					]);
					val = iter.next(nextVal);
				} else {
					val = iter.next(val.value);
				}
			}
		}
		catch(e) {
			Zotero.debug(e.message);
		} finally {
			browser.tabs.onRemoved.removeListener(tabRemovedListener);
			deferred.resolve();
			delete injections[frameId];
			clearTimeout(timeout);
		}
	};

	this.injectSingleFile = async function(tab, frameId) {
		Zotero.debug("SingleFile: injecting SingleFile into page");
		const singleFileScripts = ["lib/SingleFile/single-file-bootstrap.js", "lib/SingleFile/single-file.js"]
		await this.injectScripts(singleFileScripts, tab, frameId)
		// Also inject the config object
		await this.injectScripts('singlefile-config.js', tab, frameId);
	};
	
	this.openWindow = async function(url, options={}, tab=null) {
		if (!tab) {
			tab = await getCurrentTab();
		}
		options = Object.assign({
			width: 800,
			height: 600,
			type: "popup"
		}, options);
		let win = await browser.windows.get(tab.windowId, null);
		options.left = Math.floor(win.left + (win.width / 2) - (options.width / 2));
		options.top = Math.floor(win.top + (win.height / 2) - (options.height / 2));
			
		win = await browser.windows.create({
			url,
			type: options.type,
			width: options.width,
			height: options.height,
			left: options.left,
			top: options.top
		});
		
		// Fix positioning in Chrome when window is on second monitor
		// https://bugs.chromium.org/p/chromium/issues/detail?id=137681
		if (win.left < options.left) {
			browser.windows.update(win.id, { left: options.left });
		}
		// Fix a Firefox bug where content does not appear before resize on linux
		// https://bugzilla.mozilla.org/show_bug.cgi?id=1402110
		// this one might actually get fixed, unlike the one above
		if (Zotero.isFirefox) {
			await Zotero.Promise.delay(1000);
			browser.windows.update(win.id, {width: win.width+1});
		}
		if (typeof options.onClose == 'function') {
			browser.windows.onRemoved.addListener(function onClose(id) {
				if (id == win.id) options.onClose();
				browser.windows.onRemoved.removeListener(onClose);
			});
		}
		return win;
	};
	
	this.bringToFront = async function(drawAttention=false, tab) {
		var windowId;
		if (tab && tab.windowId) {
			windowId = tab.windowId;
		} else {
			let win = await browser.windows.getLastFocused();
			windowId = win.id;
		}
		browser.windows.update(windowId, {drawAttention, focused: true});
	}

	this.openTab = async function(url, tab) {
		if (!tab) {
			tab = await getCurrentTab();
		}
		let tabProps = { index: tab.index + 1 };
		// Firefox doesn't support openerTabId
		if (!Zotero.isFirefox) {
			tabProps.openerTabId = tab.id;
		}
		browser.tabs.create(Object.assign({url}, tabProps));
	};
	
	this.openPreferences = function(paneID, tab) {
		this.openTab(browser.runtime.getURL(`preferences/preferences.html#${paneID}`), tab);
	};
	
	this.openConfigEditor = function(tab) {
		this.openTab(browser.runtime.getURL(`preferences/config.html`), tab);
	};
	
	this.waitForTabToLoad = async function(tab) {
		if (typeof tab === 'number') {
			tab = await browser.tabs.get(tab);
		}
		if (tab.status == 'complete') {
			return;
		}
		return new Promise (async (resolve, reject) => {
			async function waitForLoad(tabId, changeInfo) {
				try {
					if (changeInfo.status == 'complete') {
						browser.tabs.onUpdated.removeListener(waitForLoad);
						resolve();
					}
				} catch (_) {}
			}
			browser.tabs.onUpdated.addListener(waitForLoad);
			setTimeout(() => {
				browser.tabs.onUpdated.removeListener(waitForLoad)
				reject(new Error('Timeout waiting for tab to load'));
			}, 5000);
		})
	}

	/**
	 * Display an old-school firefox notification by injecting HTML directly into DOM.
	 * This has a side-effect of navigation (user-initiated or JS-redirect-based) 
	 * removing the notification so we keep on re-injecting it into DOM.
	 * 
	 * The timeout argument specifies how long the notification has to be displayed for
	 * without navigation, before it is considered "seen" and further navigation on the tab
	 * will not make it re-appear.
	 * 
	 * @param {String} text
	 * @param {String[]} buttons - labels for buttons
	 * @param {Number} [seenTimeout=5000]
	 * @param {Tab} [tab=currentTab]
	 * @returns {Promise{Number}} button pressed idx or undefined if timed-out and navigated away from
	 */
	this.notify = async function(text, buttons, seenTimeout=5000, tab=null) {
		// Get current tab if not provided
		if (!tab) {
			tab = await getCurrentTab();
		} else if (typeof tab === 'number') {
			tab = await browser.tabs.get(tab);
		}
		let timedOut = false;
		seenTimeout && setTimeout(() => timedOut = true, seenTimeout);
		var response = await Zotero.Messaging.sendMessage('notify', [text, buttons, null, tab.status], tab)
		if (response != undefined || timedOut) return response;
		
		// Tab url changed or tab got removed, hence the undefined response
		// Wait half a sec to not run a busy-waiting loop
		await Zotero.Promise.delay(500)
		var tab = await browser.tabs.get(tab.id)
		if (!tab) return;
		// If it still exists try again
		return this.notify(text, buttons, seenTimeout, tab);
	};

	/**
	 * Update status and tooltip of Zotero button
	 */
	this._updateExtensionUI = async function (tab) {
		if (!tab) {
			tab = await getCurrentTab();
		}
		if (Zotero.Prefs.get('firstUse') || _isBetaBuildBeyondExpiration) return _showMessageButton(tab);
		if (!tab.active || tab.id < 0) return;
		let url = tab.url || tab.pendingUrl;
		if (!url) {
			// A new fun bug from Chrome where the url is sometimes an empty string
			return;
		}
		// Show the progress window in the button popup on pages where we can't inject it
		if (typeof browser.action?.setPopup == 'function') {
			let popup = Zotero.ProgressWindowPopup.isEnabledForTab(tab)
				? Zotero.ProgressWindowPopup.getPopupURL(tab.id)
				: '';
			browser.action.setPopup({ tabId: tab.id, popup });
		}
		
		browser.contextMenus.removeAll();
		if (!browser.contextMenus.onClicked.hasListener(_handleContextMenuClick)) {
			browser.contextMenus.onClicked.addListener(_handleContextMenuClick);
		}

		let isDisabled = _isDisabledForURL(url, true)
		if (isDisabled) {
			_showZoteroStatus(tab.id, isDisabled);
			return;
		} else {
			_enableForTab(tab.id);
		}

		let tabInfo = this.getTabInfo(tab.id);
		var isPDF = tabInfo.isPDF;
		var translators = tabInfo.translators;
		
		// Safari runs content scripts only on sites where the user has granted access, and
		// clicking the button on other sites enables the Connector on the site instead of
		// saving. Until a content script reports detection results, keep the default Z icon
		// rather than showing a save action that hasn't been determined.
		if (Zotero.isSafari && !translators && !isPDF) {
			return;
		}
		
		let showAttach = !!Zotero.Connector.selectedItem?.filesEditable;
		var showSaveMenu = (translators && translators.length) || !isPDF || showAttach;
		let unproxiedURL = Zotero.Proxies.proxyToProper(url, true);
		var showProxyMenu = !isPDF
			&& Zotero.Proxies.proxies.length > 0
			// Don't show proxy menu if already proxied
			&& !unproxiedURL;
		
		var saveMenuID;
		if (showSaveMenu) {
			saveMenuID = "zotero-context-menu-save-menu";
			browser.contextMenus.create({
				id: saveMenuID,
				title: `${Zotero.getString('general_saveTo', ZOTERO_CONFIG.CLIENT_NAME)}`,
				contexts: [...buttonContext, 'page', 'selection', ...(isPDF ? ['frame'] : [])]
			});
		}
		
		if (translators && translators.length) {
			_showTranslatorIcon(tab, translators[0]);
			_showTranslatorContextMenuItem(translators, saveMenuID);
			_showNoteContextMenuItems(translators, saveMenuID);
		} else if (isPDF) {
			Zotero.Connector_Browser._showPDFIcon(tab);
		} else {
			_showWebpageIcon(tab);
		}
		
		if (isPDF) {
			_showPDFContextMenuItem(saveMenuID, showAttach);
		} else {
			_showWebpageContextMenuItem(saveMenuID, tabInfo, showAttach);
		}
		
		// If unproxied, show "Reload via Proxy" options
		if (showProxyMenu) {
			_showProxyContextMenuItems(url);
		}
		if (unproxiedURL && !(Zotero.isFirefox && isPDF)) {
			_showCopyUnproxiedURLCopyContextMenuItem(url);
		}
		
		if (!Zotero.isChromium) {
			_showPreferencesContextMenuItem();
			_showTabContextMenuItem();
		}
	}
	
	// context menu item onclick event not supported in event pages (i.e. MV3),
	// so we handle all clicks in a single handler
	const _contextMenuHandlers = {
		"zotero-context-menu-translator-save-with-selection-note": function (info, tab) {
			Zotero.Connector_Browser.saveWithTranslator(
				tab,
				0,
				{
					note: '<blockquote>' + Zotero.Utilities.htmlSpecialChars(info.selectionText) + '</blockquote>'
				}
			);
		},
		"zotero-context-menu-webpage-withSnapshot-save": function (info, tab) {
			Zotero.Connector_Browser.saveAsWebpage(tab, 0, { snapshot: true });
		},
		"zotero-context-menu-webpage-withoutSnapshot-save": function (info, tab) {
			Zotero.Connector_Browser.saveAsWebpage(tab, 0);
		},
		"zotero-context-menu-webpage-attach-snapshot": function (info, tab) {
			Zotero.Connector_Browser.attachToCurrentItem(tab, 0);
		},
		"zotero-context-menu-pdf-save": function (info, tab) {
			Zotero.Connector_Browser.saveAsWebpage(tab);
		},
		"zotero-context-menu-pdf-attach": function (info, tab) {
			let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
			Zotero.Connector_Browser.attachToCurrentItem(tab, tabInfo.frameId, { pdf: true });
		},
		"zotero-context-menu-preferences": function () {
			browser.tabs.create({url: browser.runtime.getURL('preferences/preferences.html')});
		},
		"zotero-context-menu-copy-unproxied-url": async (info, tab) => {
			// navigator.clipboard.writeText doesn't work in the background page because it has no focus
			Zotero.Messaging.sendMessage('clipboardWrite', [Zotero.Proxies.proxyToProper(tab.url)], tab);
		},
		"zotero-context-menu-copy-unproxied-link": async (info, tab) => {
			// navigator.clipboard.writeText doesn't work in the background page because it has no focus
			Zotero.Messaging.sendMessage('clipboardWrite', [Zotero.Proxies.proxyToProper(info.linkUrl)], tab);
		},
		"zotero-context-menu-tabs": async () => {
			const tabs = await browser.tabs.query({highlighted: true, currentWindow: true});
			Zotero.debug(`Saving ${tabs.length} tabs`);
			for (let tab of tabs) {
				await _browserAction(tab);
			}
		}
	};
	
	async function _handleContextMenuClick(info, tab) {
		const id = info.menuItemId;
		// Call openPopup() before any await so Firefox preserves the user gesture
		if ((id === 'zotero-context-menu-pdf-attach' || id === 'zotero-context-menu-pdf-save')
				&& tab?.id >= 0
				&& Zotero.ProgressWindowPopup?.isEnabledForTab(tab)
				&& typeof browser.action?.openPopup == 'function') {
			if (id === 'zotero-context-menu-pdf-attach') {
				Zotero.ProgressWindowPopup.attach(tab);
			}
			else {
				Zotero.ProgressWindowPopup.save(tab);
			}
			Promise.resolve(browser.action.openPopup()).catch(e => {
				Zotero.debug(`Connector_Browser: Failed to open button popup: ${e.message}`);
			});
			return;
		}
		if (id.startsWith("zotero-context-menu-copy-unproxied")) {
			// Request permissions before other async actions otherwise
			// it's not treated like we do it within a gesture
			await browser.permissions.request({permissions: ['clipboardWrite']});
		}
		const shouldContinue = await Zotero.HostPermissions.checkChromiumActionPermissions(tab);
		if (!shouldContinue) {
			return;
		}
		if (!await _ensureScriptsInjected(tab)) {
			return;
		}

		// The PDF viewer in Chromium is apparently implemented as a special extension.
		// If you right-click on the pdf-reader UI and select a Zotero option, the handler
		// here gets passed a tab that has id == -1 and an internal extension URL.y
		if (Zotero.isChromium && tab.id === -1) {
			tab = await getCurrentTab();
		}
		const handler = _contextMenuHandlers[id];
		if (handler) {
			return handler(info, tab);
		}
		const parts = id.split('-');
		if (id.startsWith("zotero-context-menu-translator-save-")) {
			const translatorIdx = parts[parts.length-1];
			return Zotero.Connector_Browser.saveWithTranslator(tab, translatorIdx);
		}
		else if(id.startsWith("zotero-context-menu-proxy-reload-")) {
			const proxyIdx = parts[parts.length-1];
			const proxy = Zotero.Proxies.proxies[proxyIdx];
			const proxied = proxy.toProxy(tab.url);
			if (Zotero.Proxies.isPreventingRedirectLoops()) {
				Zotero.Proxies.toggleRedirectLoopPrevention(false)
			}
			browser.tabs.update({ url: proxied });
		}
	}
	
	function _showZoteroStatus(tabID, message) {
		Zotero.Connector.checkIsOnline().then(function(isOnline) {
			var icon, title;
			if (isOnline) {
				icon = getToolbarIconPaths("images/toolbar/z.png");
				title = Zotero.getString('browserAction_status_online', ZOTERO_CONFIG.CLIENT_NAME);
			}
			else if (isOnline === null) {
				// Zotero's status is unknown without localhost access, so don't claim it's offline
				icon = getToolbarIconPaths("images/toolbar/z.png");
				title = Zotero.getString('appConnector', ZOTERO_CONFIG.CLIENT_NAME);
			}
			else {
				icon = getToolbarIconPaths("images/toolbar/z-gray.png");
				title = Zotero.getString('browserAction_status_offline', ZOTERO_CONFIG.CLIENT_NAME);
			}
			if (typeof message === 'string') {
				title = message;
			}
			browser.action.setIcon({
				tabId: tabID,
				path: icon
			});

			browser.action.setTitle({
				tabId: tabID,
				title
			});
		});
		browser.action.disable(tabID);
		browser.contextMenus.removeAll();
	}

	function _enableForTab(tabID) {
		if (tabID < 0) {
			Zotero.debug('Invalid attempt to enable browser button for tab ' + tabID);
			return;
		}
		browser.action.enable(tabID);
	}
	
	// Toolbar icon naming scheme is described above makeToolbarIcons in build.sh
	function getToolbarIconPaths(imageSrc) {
		if (_darkToolbar) {
			imageSrc = imageSrc.replace(/\.png$/, '-dark.png');
		}
		return {
			32: imageSrc,
			16: imageSrc.replace('.png', '@16.png'),
			48: imageSrc.replace('.png', '@48.png'),
		}
	}
	this.getToolbarIconPaths = getToolbarIconPaths;

	function _showTranslatorIcon(tab, translator) {
		var itemType = translator.itemType;

		browser.action.setIcon({
			tabId: tab.id,
			path: getToolbarIconPaths(itemType === "multiple"
				? "images/toolbar/collection.png"
				: Zotero.ItemTypes.getImageSrc(itemType))
		});

		browser.action.setTitle({
			tabId:tab.id,
			title: _getTranslatorLabel(translator)
		});
	}

	function _showWebpageIcon(tab) {
		browser.action.setIcon({
			tabId: tab.id,
			path: getToolbarIconPaths(Zotero.ItemTypes.getImageSrc("webpage-gray"))
		});
		let withSnapshot = Zotero.Connector.isOnline ? Zotero.Connector.prefs.automaticSnapshots :
			Zotero.Prefs.get('automaticSnapshots');
		let title = Zotero.getString(withSnapshot
			? 'browserAction_saveWebpageWithSnapshot'
			: 'browserAction_saveWebpageWithoutSnapshot', ZOTERO_CONFIG.CLIENT_NAME);
		browser.action.setTitle({tabId: tab.id, title});
	}

	this._showPDFIcon = function(tab) {
		browser.action.setIcon({
			tabId: tab.id,
			path: getToolbarIconPaths(Zotero.ItemTypes.getImageSrc('pdf'))
		});
		browser.action.setTitle({
			tabId: tab.id,
			title: Zotero.getString('browserAction_savePDF', ZOTERO_CONFIG.CLIENT_NAME)
		});
	}

	function _showTranslatorContextMenuItem(translators, parentID) {
		for (var i = 0; i < translators.length; i++) {
			browser.contextMenus.create({
				id: "zotero-context-menu-translator-save-" + i,
				title: _getTranslatorLabel(translators[i]),
				parentId: parentID,
				contexts: ['page', ...buttonContext]
			});
		}
	}

	function _showNoteContextMenuItems(translators, parentID) {
		if (translators[0].itemType == "multiple") return;
		browser.contextMenus.create({
			id: "zotero-context-menu-translator-save-with-selection-note",
			title: Zotero.getString('contextMenu_saveWithNote', ZOTERO_CONFIG.CLIENT_NAME),
			parentId: parentID,
			contexts: ['selection']
		});
	}

	function _showWebpageContextMenuItem(parentID, tabInfo, showAttach) {
		var fns = [];
		fns.push(() => browser.contextMenus.create({
			id: "zotero-context-menu-webpage-withSnapshot-save",
			title: Zotero.getString('browserAction_saveWebpageWithSnapshot', ZOTERO_CONFIG.CLIENT_NAME),
			parentId: parentID,
			contexts: ['page', ...buttonContext]
		}));
		fns.push(() => browser.contextMenus.create({
			id: "zotero-context-menu-webpage-withoutSnapshot-save",
			title: Zotero.getString('browserAction_saveWebpageWithoutSnapshot', ZOTERO_CONFIG.CLIENT_NAME),
			parentId: parentID,
			contexts: ['page', ...buttonContext]
		}));
		// Swap order if automatic snapshots disabled
		let withSnapshot = Zotero.Connector.isOnline ? Zotero.Connector.prefs.automaticSnapshots :
			Zotero.Prefs.get('automaticSnapshots');
		if (!withSnapshot) {
			fns = [fns[1], fns[0]];
		}
		fns.forEach((fn) => fn());
		// SingleFile cannot be injected into CSP-sandboxed pages
		if (showAttach && !tabInfo.uninjectable) {
			browser.contextMenus.create({
				id: "zotero-context-menu-webpage-attach-snapshot",
				title: Zotero.getString('contextMenu_attachSnapshotToCurrentItem'),
				parentId: parentID,
				contexts: ['page', ...buttonContext]
			});
		}
	}

	function _showPDFContextMenuItem(parentID, showAttach) {
		let contexts = [...buttonContext, 'page', 'selection', 'frame'];
		browser.contextMenus.create({
			id: "zotero-context-menu-pdf-save",
			title: Zotero.getString('browserAction_savePDF', ZOTERO_CONFIG.CLIENT_NAME),
			parentId: parentID,
			contexts
		});
		if (showAttach) {
			browser.contextMenus.create({
				id: "zotero-context-menu-pdf-attach",
				title: Zotero.getString('contextMenu_attachPDFToCurrentItem'),
				parentId: parentID,
				contexts
			});
		}
	}

	function _showProxyContextMenuItems(url) {
		var parentID = "zotero-context-menu-proxy-reload-menu";
		browser.contextMenus.create({
			id: parentID,
			title: Zotero.getString("reloadViaProxy"),
			contexts: ['page', ...buttonContext]
		});

		var i = 0;
		for (let proxy of Zotero.Proxies.proxies) {
			let name = proxy.toDisplayName();
			browser.contextMenus.create({
				id: `zotero-context-menu-proxy-reload-${i++}`,
				title: Zotero.getString("reloadVia", name),
				parentId: parentID,
				contexts: ['page', ...buttonContext]
			});
		}
	}

	function _showCopyUnproxiedURLCopyContextMenuItem(url) {
		// No button context because clipboard API requires the document to be focused
		// and context-menu on the button moves the focus to browser chrome
		browser.contextMenus.create({
			id: `zotero-context-menu-copy-unproxied-url`,
			title: Zotero.getString('copyUnproxiedPageURL'),
			contexts: ['page', ...buttonContext]
		});
		for (let proxy of Zotero.Proxies.proxies) {
			let proxyHostname = proxy.toDisplayName();
			if (url.includes(proxyHostname)) {
				browser.contextMenus.create({
					id: `zotero-context-menu-copy-unproxied-link`,
					title: Zotero.getString('copyUnproxiedLink'),
					contexts: ['link'],
					targetUrlPatterns: [`*://*.${proxyHostname}/*`]
				});		
				break;
			}
		}
	}

	function _showTabContextMenuItem() {
		browser.contextMenus.create({
			id: "zotero-context-menu-tabs",
			title: `${Zotero.getString('general_saveTo', ZOTERO_CONFIG.CLIENT_NAME)}`,
			contexts: ['tab']
		});
	}
	function _showPreferencesContextMenuItem() {
		browser.contextMenus.create({
			type: "separator",
			id: "zotero-context-menu-pref-separator",
			contexts: ['page', ...buttonContext]
		});
		browser.contextMenus.create({
			id: "zotero-context-menu-preferences",
			title: Zotero.getString('general_preferences'),
			contexts: ['page', ...buttonContext]
		});
	}
	

	function _showMessageButton(tab) {
		browser.action.setIcon({
			tabId: tab.id,
			path: getToolbarIconPaths("images/toolbar/z.png")
		});
		browser.action.setTitle({
			tabId: tab.id,
			title: Zotero.getString('appConnector', ZOTERO_CONFIG.CLIENT_NAME)
		});
		browser.action.enable(tab.id);
	}
	
	/**
	 * Removes information about a specific tab
	 */
	function _clearInfoForTab(tabID) {
		Zotero.ProgressWindowPopup?.clearSession(tabID);
		delete _tabInfo[tabID];
		delete _tabInjections[tabID];
	}
	
	function _updateInfoForTab(tabId, url) {
		let tabInfo = Zotero.Connector_Browser.getTabInfo(tabId);
		// If URL changed reject running injections
		if (tabInfo.url !== null && tabInfo.url !== url) {
			Zotero.debug(`Connector_Browser: URL changed from ${tabInfo.url} to ${url}`);
			let injections = _tabInjections[tabId];
			if (injections) {
				for (let frameId in injections) {
					injections[frameId].reject(new Error(`URL changed for tab ${url}`));
				}
			}
		}
		// Reset tabInfo
		tabInfo = Zotero.Connector_Browser.resetTabInfo(tabId);
		tabInfo.url = url;
	}

	function _isDisabledForURL(url, excludeTests=false) {
		const isFileURL = url.startsWith('file:');
		const isExtensionPage = url.includes('-extension://');
		const isHttpPage = url.startsWith('http://') || url.startsWith('https://');
		const isZoteroExtensionPage = url.startsWith(browser.runtime.getURL(''));
		const isZoteroTestPage = isZoteroExtensionPage && url.includes('/test/data/');
		if (excludeTests && isZoteroTestPage) return false;
		if (isFileURL) {
			return Zotero.getString('extensionIsDisabled_fileURL', [ZOTERO_CONFIG.CLIENT_NAME])
		}
		if (isExtensionPage) {
			return Zotero.getString('extensionIsDisabled_extensionPage', [ZOTERO_CONFIG.CLIENT_NAME])
		}
		if (!isHttpPage) {
			return Zotero.getString('extensionIsDisabled', [ZOTERO_CONFIG.CLIENT_NAME])
		}
		return false;
	}
	
	/**
	 * Safari doesn't run content scripts in tabs that are already open when the user grants
	 * site access, so inject them on demand before performing a user action, and give
	 * translator detection a moment to report before a save mode is chosen
	 *
	 * @param tab {Object}
	 * @returns {Promise<Boolean>} False if the action should be abandoned
	 */
	async function _ensureScriptsInjected(tab) {
		if (!Zotero.isSafari) return true;
		await Zotero.Connector_Browser.injectTranslationScripts(tab);
		let startURL = Zotero.Connector_Browser.getTabInfo(tab.id).url;
		// The tabInfo object is replaced when the tab navigates, so look it up on each check
		for (let i = 0; i < 30; i++) {
			let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
			// The tab navigated elsewhere, so the action no longer applies to the page it was
			// invoked on, and the new page gets content scripts from the manifest
			if (startURL && tabInfo.url && tabInfo.url !== startURL) {
				return false;
			}
			if (tabInfo.translators) {
				break;
			}
			await Zotero.Promise.delay(100);
		}
		return true;
	}

	async function _browserAction(tab) {
		const shouldContinue = await Zotero.HostPermissions.checkChromiumActionPermissions(tab);
		if (!shouldContinue) {
			return;
		}
		if (!await _ensureScriptsInjected(tab)) {
			return;
		}

		let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
		if (_isBetaBuildBeyondExpiration) {
			Zotero.Messaging.sendMessage('expiredBetaBuild')
		}
		else if (Zotero.Prefs.get('firstUse')) {
			Zotero.Messaging.sendMessage("firstUse", null, tab)
			.then(function () {
				Zotero.Prefs.set('firstUse', false);
				Zotero.Connector_Browser._updateExtensionUI(tab);
			});
		}
		else if (Zotero.ProgressWindowPopup?.isEnabledForTab(tab)) {
			Zotero.ProgressWindowPopup.save(tab);
		}
		else {
			let hasTranslators = !!(tabInfo.translators && tabInfo.translators.length);
			let withSnapshot = tabInfo.isPDF || (Zotero.Connector.isOnline
				? Zotero.Connector.prefs.automaticSnapshots
				: Zotero.Prefs.get('automaticSnapshots'));
			Zotero.Messaging.sendMessage(
				"defaultAction",
				[
					hasTranslators ? tabInfo.instanceID : null,
					tab.title,
					{ snapshot: withSnapshot }
				],
				tab,
				hasTranslators ? null : (tabInfo.isPDF ? tabInfo.frameId : 0)
			);
		}
	}

	/**
	 * @param tab <Tab>
	 * @param i <Integer> the index of translator to save with
	 * @param options <Object>
	 * 		- fallbackOnFailure <Boolean> if translation fails, attempt to save with lower priority translators
	 * 		- note <String> add string as a note to the saved item
	 * @returns {Promise<*>}
	 */
	this.saveWithTranslator = function(tab, i, options={}) {
		let tabInfo = this.getTabInfo(tab.id);
		var translator = tabInfo.translators[i];
		
		// Set frameId to null - send message to all frames
		// There is code to figure out which frame should translate with instanceID.
		return Zotero.Messaging.sendMessage(
			"translate",
			[
				tabInfo.instanceID,
				translator.translatorID,
				options
			],
			tab,
			null
		);
	}
	
	this.saveAsWebpage = async function(tab, frameId, options={}) {
		// Share the save with the button popup, so that opening it shows this save
		if (Zotero.ProgressWindowPopup?.isEnabledForTab(tab)) {
			return Zotero.ProgressWindowPopup.save(tab);
		}
	
		if (tab.id != -1) {
			return Zotero.Messaging.sendMessage("saveAsWebpage", [tab.title, options], tab, frameId);
		}
		// Handle right-click on PDF overlay, which exists in a weird non-tab state
		else {
			let tab = await getCurrentTab();
			return Zotero.Messaging.sendMessage("saveAsWebpage", tab.title, tab);
		}
	}

	this.attachToCurrentItem = async function(tab, frameId, options={}) {
		if (Zotero.ProgressWindowPopup?.isEnabledForTab(tab)) {
			return Zotero.ProgressWindowPopup.attach(tab);
		}
		return Zotero.Messaging.sendMessage("attachToCurrentItem", [tab.title, options], tab, frameId);
	}
	
	function _getTranslatorLabel(translator) {
		var translatorName = translator.label;
		return Zotero.getString('browserAction_saveWithTranslator', [
			ZOTERO_CONFIG.CLIENT_NAME, translatorName
		]);
	}
	
	Zotero.Messaging.addMessageListener("selectDone", function(data) {
		let tabInfo = Zotero.Connector_Browser.getTabInfo(data[0]);
		tabInfo.selectCallback(JSON.parse(data[1]));
	});

	async function getCurrentTab() {
		let window = await browser.windows.getCurrent();
		let tabs = await browser.tabs.query({ active: true, windowId: window.id });
		if (tabs.length === 0) {
			throw new Error("No active tab found");
		}
		return tabs[0];
	}
	
	function logListenerErrors(listener) {
		return function() {
			try {
				var returnValue = listener.apply(this, arguments);
				if (returnValue && returnValue.then) {
					returnValue.catch(function(e) {
						if (e && e.message && e.message.startsWith('No tab with id:')) {
							Zotero.debug(e);
							return;
						}
						Zotero.logError(e);
						throw (e);
					});
				}
			} catch (e) {
				Zotero.logError(e);
				throw e;
			}
		}
	}
	
	function waitForInit(fn) {
		return async function() {
			await Zotero.initDeferred.promise;
			return fn.apply(this, arguments);
		}
	}
	
	async function onNavigation(details, historyChange=false) {
		// Ignore developer tools, item selector
		if (details.tabId <= 0
			|| details.url.indexOf(browser.runtime.getURL("itemSelector/itemSelector.html")) === 0) return;

		let tabInfo = Zotero.Connector_Browser.getTabInfo(details.tabId);

		// Ignore a history change that doesn't change URL (fired for all normal navigation)
		if (historyChange && tabInfo.url == details.url) {
			return;
		}

		let tab;
		
		// Only update button for disabled pages
		if (_isDisabledForURL(details.url, true)) {
			tab = await browser.tabs.get(details.tabId);
			return Zotero.Connector_Browser._updateExtensionUI(tab);
		}

		// If you try to inject scripts into a frame here in Firefox it claims we don't have
		// host permissions for the frame (false/bug), so we do it in onDOMContentLoaded
		// (but it makes frame translator detection slower in Firefox)
		if (!Zotero.isFirefox) {
			if (!tab) tab = await browser.tabs.get(details.tabId);
			await Zotero.Connector_Browser.onFrameLoaded(tab, details.frameId, details.url);
		}
		
		if (details.frameId !== 0) return;
		
		_updateInfoForTab(details.tabId, details.url);
		if (!tab) tab = await browser.tabs.get(details.tabId);
		Zotero.Connector_Browser._updateExtensionUI(tab);
		Zotero.Connector.reportActiveURL(tab.url);
		
		if (historyChange) {
			Zotero.Messaging.sendMessage('historyChanged');
		}
	}
	
	async function onDOMContentLoaded(details) {
		if (Zotero.isFirefox) {
			let tab = await browser.tabs.get(details.tabId);
			await Zotero.Connector_Browser.onFrameLoaded(tab, details.frameId, details.url);
		}
	}

	browser.action.onClicked.addListener(waitForInit(logListenerErrors(_browserAction)));
	
	browser.tabs.onRemoved.addListener(waitForInit(logListenerErrors(_clearInfoForTab)));
	
	browser.tabs.onActivated.addListener(waitForInit(logListenerErrors(async function(details) {
		var tab = await browser.tabs.get(details.tabId);
		if (!tab) return;
		const url = tab.url || tab.pendingUrl;
		// ??? I am seeing logged errors with url === undefined. Either way, if a tab with
		// no url gets activated, there's nothing for us to do.
		if (!url) return;
		// Ignore item selector
		if (url.indexOf(browser.runtime.getURL("itemSelector/itemSelector.html")) === 0) return;
		Zotero.debug("Connector_Browser: onActivated for " + url);
		Zotero.Connector_Browser.onTabActivated(tab);
		Zotero.Connector.reportActiveURL(url);
	})));

	if (browser.windows?.onFocusChanged) {
		browser.windows.onFocusChanged.addListener(waitForInit(logListenerErrors(function(windowId) {
			if (windowId !== browser.windows.WINDOW_ID_NONE) {
				Zotero.Connector.checkIsOnline();
			}
		})));
	}
	
	browser.webNavigation.onCommitted.addListener(waitForInit(logListenerErrors(onNavigation)));
	browser.webNavigation.onDOMContentLoaded.addListener(waitForInit(logListenerErrors(onDOMContentLoaded)))
	// Safari doesn't implement webNavigation.onHistoryStateUpdated, so feature-detect it. Where it's
	// missing, the historyMonitor content script reports same-document navigations instead.
	if (browser.webNavigation.onHistoryStateUpdated) {
		browser.webNavigation.onHistoryStateUpdated.addListener(waitForInit(logListenerErrors(details => onNavigation(details, true))));
	}
	else {
		this.onHistoryStateUpdated = waitForInit(logListenerErrors(
			(url, tab) => onNavigation({url, tabId: tab.id, frameId: 0}, true)
		));
	}
}

Zotero.initGlobal();
