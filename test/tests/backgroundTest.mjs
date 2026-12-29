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
		it('can hide page menu entries without changing the toolbar menu', async function() {
			let { enabled, disabled } = await background(async function() {
				let [tab] = await browser.tabs.query({ active: true, currentWindow: true });
				tab.url = 'https://example.com/';
				let sandbox = sinon.createSandbox();
				try {
					let get = sandbox.stub(Zotero.Prefs, 'get').callThrough();
					get.withArgs('firstUse').returns(false);
					sandbox.stub(Zotero.Connector_Browser, 'getTabInfo').returns({
						translators: [{ label: 'Test', itemType: 'journalArticle' }]
					});
					let create = sandbox.spy(browser.contextMenus, 'create');
					await Zotero.Connector_Browser._updateExtensionUI(tab);
					let enabled = create.args.map(([item]) => item);
					create.resetHistory();
					get.withArgs('showPageContextMenu').returns(false);
					await Zotero.Connector_Browser._updateExtensionUI(tab);
					return { enabled, disabled: create.args.map(([item]) => item) };
				}
				finally {
					sandbox.restore();
					await Zotero.Connector_Browser._updateExtensionUI();
				}
			});

			assert.isTrue(enabled.some(item => item.contexts.includes('page')));
			assert.isTrue(enabled.some(item => item.contexts.includes('selection')));
			let toolbar = enabled.filter(item => item.contexts.includes('action'));
			assert.isNotEmpty(toolbar);
			assert.deepEqual(disabled.map(item => item.id), toolbar.map(item => item.id));
			for (let item of disabled) {
				assert.sameMembers(item.contexts, ['browser_action', 'action']);
			}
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