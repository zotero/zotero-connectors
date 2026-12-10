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

// We cannot display a progress window in Firefox PDFs and if CSP sets a sandbox
// We detect it and initiate a save directly from the background page
// and changes the action button into a "tick.png" icon after the save is complete
Zotero.WebRequestIntercept.addListener('headersReceived', function(details) {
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
			else if (contentType.includes("application/octet-stream")
					&& details.url.includes(".pdf") && details.type === "main_frame") {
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

Zotero.Utilities.saveWithoutProgressWindow = async function (tab, frameId) {
	let url = tab.url;
	let tabInfo = Zotero.Connector_Browser.getTabInfo(tab.id);
	const pdf = tabInfo.isPDF;
	// Get URL from iframe
	if (frameId) {
		({ url } = await browser.webNavigation.getFrame({ tabId: tab.id, frameId }));
	}
	
	var data = {
		url,
		pdf,
		mimeType: tabInfo.contentType,
		sessionID: Zotero.Utilities.randomString()
	};
	if (pdf) {
		data.title = tab.title || new URL(url).pathname.split('/').pop();
	}
	else {
		data.title = url;
	}
	try {
		browser.action.setIcon({
			tabId:tab.id,
			path: Zotero.Connector_Browser.getToolbarIconPaths('images/toolbar/loading.png')
		});
		browser.action.setTitle({
			tabId:tab.id,
			title: Zotero.getString('browserAction_saving')
		});
		
		try {
			// Check availability before fetching the attachment
			await Zotero.Connector.ping();
			await Zotero.ItemSaver.saveStandaloneAttachmentToZotero(data, data.sessionID, tab);
		}
		catch (e) {
			if (e.status !== 0 || !pdf) throw e;
			data.linkMode = 'imported_url';
			await Zotero.ItemSaver.saveAttachmentToServer(data, tab);
		}
		
		browser.action.setIcon({
			tabId: tab.id,
			path: Zotero.Connector_Browser.getToolbarIconPaths('images/toolbar/tick.png')
		});
		browser.action.setTitle({
			tabId:tab.id,
			title: Zotero.getString('browserAction_saved')
		});
		tabInfo.isPDF = false;
	
	} catch (e) {
		if (e.status !== 0) {
			Zotero.logError(e);
		}
		
		browser.action.setIcon({
			tabId: tab.id,
			path: Zotero.Connector_Browser.getToolbarIconPaths('images/toolbar/cross.png')
		});
		
		browser.action.setTitle({
			tabId: tab.id,
			title: Zotero.getString('browserAction_saveFailed', ZOTERO_CONFIG.CLIENT_NAME)
		});
	}
}
