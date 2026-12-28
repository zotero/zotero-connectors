/*
	***** BEGIN LICENSE BLOCK *****
	
	Copyright © 2017 Center for History and New Media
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

import { Tab, background, getExtensionURL } from '../support/utils.mjs';

describe('Connector_Browser', function() {
	var tab = new Tab();

	describe('#getAllCookies()', function() {
		it('uses only the Firefox FPI cookie jar associated with the tab', async function() {
			let result = await background(async function() {
				let isFirefox = Zotero.isFirefox;
				Zotero.isFirefox = true;
				sinon.stub(browser.tabs, 'get').resolves({
					id: 123,
					url: 'https://reader.example.com/article',
					cookieStoreId: 'firefox-container-1',
				});
				sinon.stub(browser.cookies, 'getAll');
				browser.cookies.getAll.onFirstCall().rejects(new Error(
					"First-Party Isolation is enabled, but the required 'firstPartyDomain' attribute was not set."
				));
				browser.cookies.getAll.onSecondCall().resolves([
					{name: 'correct', firstPartyDomain: 'example.com'},
					{name: 'unrelated', firstPartyDomain: 'unrelated.example'},
					{name: 'unpartitioned', firstPartyDomain: ''},
				]);
				browser.cookies.getAll.onThirdCall().resolves([
					{name: 'correct', firstPartyDomain: 'example.com'},
				]);
				try {
					let cookies = await Zotero.Connector_Browser.getAllCookies({
						url: 'https://attachments.example.net/file.pdf',
						partitionKey: {},
					}, {
						id: 123,
						url: 'https://reader.example.com/article',
						cookieStoreId: 'firefox-container-1',
					});
					return {
						cookies,
						secondCallDetails: browser.cookies.getAll.secondCall.args[0],
						thirdCallDetails: browser.cookies.getAll.thirdCall.args[0],
						tabsGetCalled: browser.tabs.get.called,
					};
				}
				finally {
					browser.tabs.get.restore();
					browser.cookies.getAll.restore();
					Zotero.isFirefox = isFirefox;
				}
			});

			assert.deepEqual(result.cookies, [
				{name: 'correct', firstPartyDomain: 'example.com'}
			]);
			assert.deepEqual(result.secondCallDetails, {
				url: 'https://attachments.example.net/file.pdf',
				partitionKey: {},
				storeId: 'firefox-container-1',
				firstPartyDomain: null,
			});
			assert.deepEqual(result.thirdCallDetails, {
				url: 'https://attachments.example.net/file.pdf',
				partitionKey: {},
				storeId: 'firefox-container-1',
				firstPartyDomain: 'example.com',
			});
			assert.isFalse(result.tabsGetCalled);
		});

		it('uses the Safari cookie store associated with the tab', async function() {
			let details = await background(async function() {
				let isSafari = Zotero.isSafari;
				Zotero.isSafari = true;
				sinon.stub(browser.cookies, 'getAllCookieStores').resolves([
					{id: 'persistent-1', tabIds: []},
					{id: 'persistent-2', tabIds: [123]}
				]);
				sinon.stub(browser.cookies, 'getAll').resolves([]);
				try {
					await Zotero.Connector_Browser.getAllCookies({url: 'https://example.com/'}, { id: 123 });
					return browser.cookies.getAll.firstCall.args[0];
				}
				finally {
					browser.cookies.getAllCookieStores.restore();
					browser.cookies.getAll.restore();
					Zotero.isSafari = isSafari;
				}
			});

			assert.deepEqual(details, {
				url: 'https://example.com/',
				storeId: 'persistent-2'
			});
		});
	});
	
	describe('#_updateExtensionUI()', function() {
		it('supports disabling page context menus without disabling save-button menus', async function() {
			let result = await background(async function() {
				let sandbox = sinon.createSandbox();
				let proxies = Zotero.Proxies.proxies;
				let isSafari = Zotero.isSafari;
				let pref = Zotero.Prefs.getDefault().showPageContextMenu;
				let showPageContextMenu = pref;
				let prefGet = Zotero.Prefs.get;
				let menus = [];
				let tabInfo = {};
				let isProxied = false;
				let tab = { id: 123, active: true, url: 'https://example.test.proxy.test/article' };
				let translator = { label: 'Test Translator', itemType: 'journalArticle' };
				try {
					sandbox.stub(Zotero.Prefs, 'get').callsFake(name => {
						if (name == 'showPageContextMenu') return showPageContextMenu;
						if (name == 'firstUse') return false;
						return prefGet.call(Zotero.Prefs, name);
					});
					sandbox.stub(Zotero.Connector_Browser, 'getTabInfo').callsFake(() => tabInfo);
					sandbox.stub(Zotero.Proxies, 'proxyToProper').callsFake(() => isProxied ? 'https://example.test/article' : false);
					Zotero.Proxies.proxies = [{ toDisplayName: () => 'proxy.test' }];
					sandbox.stub(Zotero.ProgressWindowPopup, 'isEnabledForTab').returns(false);
					sandbox.stub(browser.action, 'setPopup');
					sandbox.stub(browser.action, 'setIcon');
					sandbox.stub(browser.action, 'setTitle');
					sandbox.stub(browser.action, 'enable');
					sandbox.stub(browser.contextMenus.onClicked, 'hasListener').returns(true);
					sandbox.stub(browser.contextMenus, 'removeAll').callsFake(() => { menus = []; });
					sandbox.stub(browser.contextMenus, 'create').callsFake(menu => menus.push(menu));

					async function update(show, info, proxied = false) {
						showPageContextMenu = show;
						tabInfo = info;
						isProxied = proxied;
						await Zotero.Connector_Browser._updateExtensionUI(tab);
						return menus;
					}

					let enabled = await update(pref, { translators: [translator] });
					let disabled = await update(false, { translators: [translator] });
					let generic = await update(false, { translators: [] });
					let pdf = await update(false, { isPDF: true });
					let pdfWithTranslator = await update(false, { isPDF: true, translators: [translator] });
					let proxiedEnabled = await update(true, { translators: [translator] }, true);
					let proxiedDisabled = await update(false, { translators: [translator] }, true);
					let reenabled = await update(true, { translators: [translator] });
					Zotero.isSafari = true;
					let safariEnabled = await update(true, { translators: [translator] });
					let safariDisabled = await update(false, { translators: [translator] });
					return { pref, enabled, disabled, generic, pdf, pdfWithTranslator,
						proxiedEnabled, proxiedDisabled, reenabled, safariEnabled, safariDisabled };
				}
				finally {
					sandbox.restore();
					Zotero.Proxies.proxies = proxies;
					Zotero.isSafari = isSafari;
				}
			});

			const getMenu = (menus, id) => menus.find(menu => menu.id == 'zotero-context-menu-' + id);
			assert.isTrue(result.pref);
			assert.include(getMenu(result.enabled, 'save-menu').contexts, 'page');
			assert.include(getMenu(result.enabled, 'translator-save-with-selection-note').contexts, 'selection');
			assert.deepEqual(result.reenabled, result.enabled);
			for (let menus of [result.disabled, result.generic, result.pdf, result.pdfWithTranslator, result.proxiedDisabled]) {
				for (let menu of menus) {
					assert.isTrue(menu.contexts.every(context => ['browser_action', 'action', 'tab'].includes(context)));
					if (menu.parentId) {
						let parent = menus.find(candidate => candidate.id == menu.parentId);
						assert.exists(parent);
						assert.includeMembers(parent.contexts, menu.contexts);
					}
				}
			}
			assert.include(getMenu(result.disabled, 'translator-save-0').contexts, 'action');
			assert.exists(getMenu(result.disabled, 'webpage-withSnapshot-save'));
			assert.exists(getMenu(result.disabled, 'webpage-withoutSnapshot-save'));
			assert.exists(getMenu(result.disabled, 'proxy-reload-0'));
			assert.notExists(getMenu(result.disabled, 'translator-save-with-selection-note'));
			assert.exists(getMenu(result.generic, 'webpage-withSnapshot-save'));
			assert.exists(getMenu(result.pdf, 'pdf-save'));
			assert.exists(getMenu(result.pdfWithTranslator, 'pdf-save'));
			assert.exists(getMenu(result.proxiedEnabled, 'copy-unproxied-link'));
			assert.notExists(getMenu(result.proxiedDisabled, 'copy-unproxied-link'));
			assert.exists(getMenu(result.proxiedDisabled, 'copy-unproxied-url'));
			assert.deepEqual(result.safariDisabled, result.safariEnabled);
		});
	});

	describe('onPDFFrame', function() {
		it('sets icon to PDF if no translators present', async function () {
			try {
				let bgPromise = background(function() {
					Zotero.Prefs.set('firstUse', false);
					let stub = sinon.stub(Zotero.Connector_Browser, '_showPDFIcon');
					var deferred = Zotero.Promise.defer();
					stub.callsFake(deferred.resolve);
					
					// Independent of the online status of Zotero client we need to observe content types
					// to trigger the onPDFFrame icon, but don't want to affect the already attached
					// observer state, so we generate a custom function to work with
					let customObserver = details => Zotero.ContentTypeHandler.onHeadersReceived(details);
					Zotero.WebRequestIntercept.addListener('headersReceived', customObserver);
					deferred.promise.then(() => Zotero.WebRequestIntercept.removeListener('headersReceived', customObserver));
					return deferred.promise;
				});
				const url = getExtensionURL('test/data/framePDF.html');
				await tab.init(url);
				await bgPromise;
	
				let result = await background(() => {
					return Zotero.Connector_Browser._showPDFIcon.called;
				});
				assert.isTrue(result);
			} finally {
				await background(function() {
					Zotero.Connector_Browser._showPDFIcon.restore()
				});
				if (tab.tabId) {
					await tab.close();
				}
			}
		});
	});
});