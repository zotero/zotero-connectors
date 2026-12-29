/*
	***** BEGIN LICENSE BLOCK *****
	
	Copyright © 2018 Center for History and New Media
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

// We cannot display an in-page progress window in Firefox PDFs or CSP-sandboxed pages,
// so we detect them and save from the background page using the extension button popup.
Zotero.WebRequestIntercept.addListener('headersReceived', function(details) {
	if (details.type !== "main_frame") return;
	// Proxy login is a POST method that gets redirected to the final destination via a 302
	if (details.method != "GET" && details.statusCode < 300 && details.statusCode >= 400) return;
	
	let isPDF = false;
	let isCSPProtected = false;
	const contentType = details.responseHeadersObject['content-type']?.split(';')[0]?.trim();

	// Firefox currently does not allow to inject scripts into pdf pages
	// See https://bugzilla.mozilla.org/show_bug.cgi?id=1454760#c3
	if (Zotero.isFirefox) {
		if (contentType) {
			if (contentType.includes("application/pdf")) {
				isPDF = true;
			}
			// While Firefox will show the PDF viewer for application/octet-stream, it must pass some
			// additional checks: the URL must end in .pdf and the PDF must be a top-level document.
			// https://searchfox.org/mozilla-central/rev/50c3cf7a3c931409b54efa009795b69c19383541/toolkit/components/pdfjs/content/PdfStreamConverter.jsm#1100-1121
			else if (contentType.includes("application/octet-stream") && details.url.includes(".pdf")) {
				isPDF = true;
			}
		}
	}
	
	if (!isPDF) {
		// Address pages like github gists where we are prevented from injecting the progress window due to
		// the restrictive CSP.
		const csp = details.responseHeadersObject['content-security-policy'];
		isCSPProtected = isCSPSandboxedWithoutScripts(csp);
	}
	
	if (!isPDF && !isCSPProtected) return;
	
	// Somehow browser.webNavigation.onCommitted runs later than headersReceived
	setTimeout(async function() {
		var tab = await browser.tabs.get(details.tabId);
		let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
		tabInfo.uninjectable = true;
		tabInfo.isPDF = isPDF;
		tabInfo.contentType = contentType;
		Zotero.Connector_Browser._updateExtensionUI(tab);
	}, 100);
});

/**
 * Whether a Content-Security-Policy header value contains a `sandbox` directive that
 * doesn't allow scripts. Only directive names are matched, so e.g. host sources like
 * `www.sandbox.paypal.com` don't count.
 *
 * @param {String} [csp] - Header value; may contain multiple comma-separated policies
 * @returns {Boolean}
 */
function isCSPSandboxedWithoutScripts(csp) {
	if (!csp) return false;
	for (let policy of csp.split(',')) {
		for (let directive of policy.split(';')) {
			let [name, ...values] = directive.trim().toLowerCase().split(/\s+/);
			if (name === 'sandbox' && !values.includes('allow-scripts')) {
				return true;
			}
		}
	}
	return false;
}

/**
 * @param {Tab} tab
 * @param {String} url - Page or frame URL to save
 * @param {Object} [session] - Progress window popup session (see Zotero.ProgressWindowPopup)
 * 	that is updated with the save progress
 */
Zotero.Utilities.saveWithExtensionPopup = async function (tab, url, session) {
	let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
	const pdf = tabInfo.isPDF;
	
	var data = {
		url,
		pdf,
		// Not set for PDFs in frames
		mimeType: tabInfo.contentType || (pdf ? 'application/pdf' : undefined),
		sessionID: session?.sessionID || Zotero.Utilities.randomString()
	};
	if (pdf) {
		data.title = tab.title || new URL(url).pathname.split('/').pop();
	}
	else {
		data.title = url;
	}
	
	// The attachment row in the progress window
	let progressItem = {
		id: 1,
		iconSrc: Zotero.ItemTypes.getImageSrc(pdf ? 'attachment-pdf' : 'webpage', false),
		title: data.title,
		progress: 0,
		itemType: Zotero.getString(`itemType_${pdf ? 'pdf' : 'webpage'}`)
	};
	if (session) {
		session.items = [progressItem];
		session.readyDeferred?.resolve();
	}
	
	try {
		try {
			// Check availability before fetching the attachment
			await Zotero.Connector.ping();
			let targetPromise = session && Zotero.ProgressWindowPopup.recordTarget(session);
			let result = await Zotero.ItemSaver.saveStandaloneAttachmentToZotero(data, data.sessionID, tab);
			if (session) {
				await targetPromise;
				// If files couldn't be saved to the selected library, Zotero has switched to
				// My Library for the save
				if (!session.target) {
					await Zotero.ProgressWindowPopup.recordTarget(session);
				}
			}
			if (session && result?.canRecognize) {
				try {
					let item = await Zotero.Connector.callMethod("getRecognizedItem", { sessionID: data.sessionID });
					if (item) {
						session.items = [
							{ ...item, id: 2, iconSrc: Zotero.ItemTypes.getImageSrc(item.itemType, false), progress: 100 },
							progressItem
						];
						progressItem.parentItem = 2;
					}
				}
				catch (e) {
					Zotero.logError(e);
				}
			}
		}
		catch (e) {
			if (e.status !== 0 || !pdf) throw e;
			data.linkMode = 'imported_url';
			if (session) {
				session.savedToServer = true;
			}
			await Zotero.ItemSaver.saveAttachmentToServer(data, tab);
		}
		progressItem.progress = 100;
	
	} catch (e) {
		if (e.status !== 0) {
			Zotero.logError(e);
		}
		progressItem.progress = false;
		if (session) {
			session.error = e.status === 0 ? 'clientRequired' : 'unexpectedError';
		}
	}
	finally {
		if (session) {
			session.done = true;
			session.readyDeferred?.resolve();
		}
	}
};

/**
 * Attaches a PDF in an uninjectable tab (or embedded Firefox PDF frame) directly to the item
 * currently selected in Zotero, updating `session` for the extension button popup.
 *
 * @param {Tab} tab
 * @param {String} url - Page or frame URL to attach
 * @param {Object} session - Progress window popup attach session
 */
async function attachPDFWithExtensionPopup(tab, url, session) {
	let title = tab.title || new URL(url).pathname.split('/').pop();
	let progressItem;

	try {
		await Zotero.Connector.ping();
		let selectedItem = Zotero.Connector.selectedItem;
		if (!selectedItem) {
			session.error = selectedItem === null ? 'noSelectedItem' : 'upgradeClient';
			return;
		}
		if (selectedItem.filesEditable === false) {
			session.error = 'filesNotEditable';
			return;
		}

		progressItem = {
			id: 2,
			parentItem: 1,
			iconSrc: Zotero.ItemTypes.getImageSrc('attachment-pdf', false),
			title,
			progress: 0,
			itemType: Zotero.getString('itemType_pdf')
		};
		session.items = [
			{
				id: 1,
				iconSrc: Zotero.ItemTypes.getImageSrc(selectedItem.itemType, false),
				title: selectedItem.title,
				progress: 100,
				itemsLoaded: 1,
				itemType: selectedItem.itemType
			},
			progressItem
		];
		session.readyDeferred.resolve();

		await Zotero.ItemSaver.saveAttachmentToZotero({
			url,
			mimeType: 'application/pdf',
			title,
			targetItemID: selectedItem.id
		}, null, tab);
		progressItem.progress = 100;
	}
	catch (e) {
		if (progressItem) {
			progressItem.progress = false;
		}
		if (e instanceof Zotero.Connector.CommunicationError && e.status === 0) {
			session.error = 'clientRequired';
		}
		else if (e.value?.error === 'INVALID_ITEM') {
			session.error = 'noSelectedItem';
		}
		else if (e.value?.error === 'LIBRARY_FILES_NOT_EDITABLE') {
			session.error = 'filesNotEditable';
		}
		else {
			Zotero.logError(e);
			session.error = 'unexpectedError';
		}
	}
	finally {
		session.done = true;
		session.readyDeferred.resolve();
	}
}

/**
 * On pages where we cannot inject scripts (Firefox PDFs, Firefox embedded PDF frames, and
 * CSP-sandboxed pages), we cannot show the in-page progress window. Instead, the progress window
 * is shown in the extension button popup, which is set for such tabs in
 * Zotero.Connector_Browser._updateExtensionUI(). The popup (progressWindow/progressWindowPopup.js)
 * uses these methods to save the page and update the save session.
 */
Zotero.ProgressWindowPopup = new function () {
	// tabId -> latest save/attach session
	const sessions = new Map();
	
	this.isEnabledForTab = function (tab) {
		if (typeof browser.action?.setPopup != 'function') return false;
		let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
		return !!((tabInfo.uninjectable || (Zotero.isFirefox && tabInfo.isPDF && tabInfo.frameId))
			&& !(tabInfo.translators && tabInfo.translators.length));
	};
	
	this.getPopupURL = function (tabId) {
		return browser.runtime.getURL(`progressWindow/progressWindow.html?tabId=${tabId}`);
	};
	
	function serialize(session, { reopened = false } = {}) {
		let { sessionID, isPDF, attachToCurrentItem, items, done, error, savedToServer, target } = session;
		// Include changes that are still being sent, so that they're not lost if the popup is
		// reopened before that
		let userUpdate = session.nextUpdate || session.currentUpdate || session.userUpdate;
		return {
			sessionID,
			isPDF: !!isPDF,
			attachToCurrentItem: !!attachToCurrentItem,
			items,
			done,
			error,
			savedToServer: !!savedToServer,
			target: target || null,
			userUpdate: userUpdate || null,
			reopened
		};
	}
	
	async function getSaveURL(tab, tabInfo) {
		if (tabInfo.frameId) {
			let { url } = await browser.webNavigation.getFrame({ tabId: tab.id, frameId: tabInfo.frameId });
			return url;
		}
		return tab.url;
	}
	
	/**
	 * Get the selected target and the available targets and tags from the client
	 *
	 * @returns {Promise<Object>} `target` is null if attachments can't be saved to the selected
	 * 	library, in which case Zotero switches to My Library when saving
	 */
	async function fetchTargets() {
		let response = await Zotero.Connector.callMethod("getSelectedCollection", { switchToReadableLibrary: true });
		let target = null;
		if (response.libraryEditable !== false && response.filesEditable !== false) {
			let id = response.id;
			// The client returns null for libraries and a numeric id for collections
			if (!id) {
				id = "L" + response.libraryID;
			}
			else if (typeof id != 'string') {
				id = "C" + id;
			}
			target = { id, name: response.name, filesEditable: response.filesEditable };
		}
		// Attachments can only be saved to libraries with file editing
		let targets = (response.targets || [])
			.filter(t => t.filesEditable)
			.map(t => ({ ...t, level: t.level || 0 }));
		let tags = {};
		for (let [libraryID, tagArr] of Object.entries(response.tags || {})) {
			tags[libraryID] = [...new Set(tagArr.map(item => item.tag))];
		}
		return { target, targets, tags };
	}
	
	/**
	 * Store the target that the page is being saved to, since the selected collection in the client
	 * might change by the time the popup is reopened
	 */
	this.recordTarget = async function (session) {
		try {
			session.target = (await fetchTargets()).target;
		}
		catch (e) {
			Zotero.debug(`ProgressWindowPopup: Failed to get the save target: ${e.message}`);
		}
	};
	
	/**
	 * Returns the target of the tab's save and the available targets and tags, or null if the client
	 * isn't available
	 */
	this.getTargets = async function (tabId) {
		let session = sessions.get(tabId);
		if (!session || session.attachToCurrentItem) return null;
		let result;
		try {
			result = await fetchTargets();
		}
		catch (e) {
			return null;
		}
		// After the save the currently selected target isn't necessarily where the item is
		result.target = session.target || (session.done ? null : result.target);
		return result;
	};
	
	function startSession(tab, fields, run) {
		let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
		let session = {
			sessionID: Zotero.Utilities.randomString(),
			items: [],
			done: false,
			error: null,
			readyDeferred: Zotero.Promise.defer(),
			...fields
		};
		sessions.set(tab.id, session);
		session.promise = (async () => {
			try {
				let url = await getSaveURL(tab, tabInfo);
				await run(tab, url, session);
			}
			catch (e) {
				Zotero.logError(e);
				session.error = 'unexpectedError';
				session.done = true;
				session.readyDeferred.resolve();
			}
		})();
		return session.promise;
	}
	
	/**
	 * Saves the page in the tab, reusing an existing non-errored standalone save. Synchronously
	 * registers the session before returning so browser.action.openPopup() can be called in the
	 * same user gesture.
	 */
	this.save = function (tab) {
		let existing = sessions.get(tab.id);
		if (existing && !existing.error && !existing.attachToCurrentItem) {
			return existing.promise;
		}
		let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
		return startSession(tab, {
			isPDF: tabInfo.isPDF,
			savedToServer: false,
			// Where the item is saved in the client
			target: null,
			// Last update accepted by the client, the one being sent and the one to send next
			userUpdate: null,
			currentUpdate: null,
			nextUpdate: null,
			updatePromise: null
		}, Zotero.Utilities.saveWithExtensionPopup);
	};
	
	/**
	 * Attaches the PDF in the tab to the currently selected item in Zotero. Synchronously
	 * registers the session before returning so browser.action.openPopup() can be called in the
	 * same user gesture.
	 */
	this.attach = function (tab) {
		return startSession(tab, { attachToCurrentItem: true }, attachPDFWithExtensionPopup);
	};

	/**
	 * Returns the latest session for the tab (including a completed or in-progress attach),
	 * starting a standalone save if none exists (or the previous session failed and was already
	 * shown)
	 */
	this.getSession = async function (tabId) {
		let session = sessions.get(tabId);
		if (!session || (session.error && session.shown)) {
			let tab = await browser.tabs.get(tabId);
			session = sessions.get(tabId);
			if (!session || (session.error && session.shown)) {
				this.save(tab);
				session = sessions.get(tabId);
			}
		}
		await session.readyDeferred.promise;
		let reopened = !!session.shown;
		session.shown = true;
		return serialize(session, { reopened });
	};
	
	/**
	 * Resolves with the session once the save is complete
	 */
	this.waitForSave = async function (tabId, sessionID) {
		let session = sessions.get(tabId);
		if (!session || (sessionID && session.sessionID != sessionID)) {
			throw new Error(`No progress window popup session for tab ${tabId}`);
		}
		await session.promise;
		return serialize(session);
	};
	
	/**
	 * Updates the target, tags and note of the saved item from the progress window
	 *
	 * @returns {Promise<Object>} `success` and the `target` that the item is in
	 */
	this.updateSession = async function (tabId, data) {
		let session = sessions.get(tabId);
		if (!session || session.attachToCurrentItem) return { success: false };
		// Updates are sent one at a time. If there's one in progress, this one is sent after it,
		// replacing any already-queued update.
		session.nextUpdate = data;
		if (!session.updatePromise) {
			session.updatePromise = sendUpdates(session);
		}
		let success = await session.updatePromise;
		return { success, target: session.target };
	};
	
	async function sendUpdates(session) {
		try {
			// The session doesn't exist in the client until the save request is made
			await session.promise;
			while (session.nextUpdate && !session.error && !session.savedToServer) {
				let data = session.currentUpdate = session.nextUpdate;
				session.nextUpdate = null;
				await Zotero.Connector.callMethod("updateSession", {
					sessionID: session.sessionID,
					target: data.target.id,
					tags: data.tags,
					note: data.note.replace(/\n/g, "<br>")
				});
				session.userUpdate = data;
				session.target = data.target;
			}
			return true;
		}
		catch (e) {
			Zotero.logError(e);
			return false;
		}
		finally {
			session.currentUpdate = session.nextUpdate = session.updatePromise = null;
		}
	}
	
	// Called when the tab navigates or is closed
	this.clearSession = function (tabId) {
		sessions.delete(tabId);
	};
};
