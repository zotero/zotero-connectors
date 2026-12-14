/*
	***** BEGIN LICENSE BLOCK *****

	Copyright © 2026 Corporation for Digital Scholarship
					Vienna, Virginia, USA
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

/**
 * The injected-page interface to disposable remote translator operations.
 */
Zotero.RemoteTranslate = new function() {
	const handlers = new Map();

	// Head elements retained for offscreen translation. <noscript> is intentionally omitted
	// because translateHost strips it before parsing.
	const remoteHeadElements = new Set([
		'base',
		'link',
		'meta',
		'title',
		'style',
		'script',
		'template',
	]);

	function isInvalidHeadChild(node) {
		return (node.nodeType == Node.ELEMENT_NODE && !remoteHeadElements.has(node.localName))
			|| (node.nodeType == Node.TEXT_NODE && node.nodeValue.trim() != '');
	}

	this.detect = function({ document, translators } = {}) {
		// Passing a translator is only supported for Translator Tester in debug builds.
		if (!Zotero.isDebug) translators = null;
		return detect({ document, translators });
	};

	this.translate = async function({
		document,
		translators,
		onSelect,
		onItemSaving,
		onDebug,
		onError,
		onTranslatorFallback
	} = {}) {
		let operationID = Zotero.Utilities.randomString();
		let firstTranslator = Array.isArray(translators) ? translators[0] : translators;
		// Only multiple-item translators need live checkbox state, so avoid touching the page DOM otherwise
		let updateLiveElements = firstTranslator?.itemType == 'multiple';
		handlers.set(operationID, {
			onSelect,
			onItemSaving,
			onDebug,
			onError,
			onTranslatorFallback
		});
		try {
			let result = await Zotero.TranslateHostFrameManager.translate({
				operationID,
				document: serializeDocument(document, true, updateLiveElements),
				translators: serializeAvailableTranslators(translators),
				handlers: {
					select: !!onSelect,
					itemSaving: !!onItemSaving,
					debug: !!onDebug,
					error: !!onError,
					translatorFallback: !!onTranslatorFallback
				}
			});
			return {
				items: result.items,
				proxy: result.proxy && new Zotero.Proxy(result.proxy)
			};
		}
		finally {
			handlers.delete(operationID);
		}
	};

	async function detect({ document, translators } = {}) {
		let operationID = Zotero.Utilities.randomString();
		let result = await Zotero.TranslateHostFrameManager.detect({
			operationID,
			document: serializeDocument(document, false),
			translators: serializeAvailableTranslators(translators)
		});
		return {
			translators: result.translators.map(translator => new Zotero.Translator(translator)),
			observers: result.observers
		};
	}

	function serializeDocument(document, includeCookie, updateLiveElements = false) {
		if (updateLiveElements) {
			// HTML serialization does not otherwise reflect the live checked state.
			for (let checkbox of document.querySelectorAll('input[type=checkbox]')) {
				if (checkbox.checked) checkbox.setAttribute('checked', '');
				else checkbox.removeAttribute('checked');
			}
		}
		let cookie = '';
		if (includeCookie) {
			try {
				cookie = document.cookie;
			}
			catch (e) {}
		}
		let html = document.documentElement.outerHTML;
		let head = document.head;
		if (head && [...head.childNodes].some(isInvalidHeadChild)) {
			head = head.cloneNode(true);
			for (const node of [...head.childNodes]) {
				if (isInvalidHeadChild(node)) node.remove();
			}

			// A shallow document-element clone serializes as just its opening and closing tags.
			// Insert the sanitized head and original body between them without cloning the body.
			let rootHTML = document.documentElement.cloneNode(false).outerHTML;
			let closingTag = `</${document.documentElement.localName}>`;
			html = rootHTML.slice(0, -closingTag.length)
				+ head.outerHTML
				+ document.body.outerHTML
				+ closingTag;
		}
		return {
			html,
			url: document.location.href,
			cookie
		};
	}

function serializeAvailableTranslators(translators) {
		if (!translators) return null;
		if (!Array.isArray(translators)) translators = [translators];
		return translators.map(translator => ({
			translatorID: translator.translatorID,
			proxy: translator.proxy?.toJSON ? translator.proxy.toJSON() : translator.proxy
		}));
	}

	// Items are passed as JSON strings to preserve their order (see Connector_Browser.onSelect in messages.js)
	Zotero.Messaging.addMessageListener('RemoteTranslate.select', async ([operationID, itemsJSON]) => {
		let items = JSON.parse(itemsJSON);
		let handler = handlers.get(operationID)?.onSelect;
		if (!handler) return JSON.stringify(items);
		let selected = await new Promise((resolve, reject) => {
			try {
				let result = handler(null, items, resolve);
				if (result && typeof result.then === 'function') {
					result.catch(reject);
				}
			}
			catch (e) {
				reject(e);
			}
		});
		return selected === undefined ? selected : JSON.stringify(selected);
	});

	Zotero.Messaging.addMessageListener('RemoteTranslate.itemSaving', ([operationID, item]) => {
		return handlers.get(operationID)?.onItemSaving?.(null, item);
	});

	Zotero.Messaging.addMessageListener('RemoteTranslate.onDebug', ([operationID, message]) => {
		return handlers.get(operationID)?.onDebug?.(null, message);
	});

	Zotero.Messaging.addMessageListener('RemoteTranslate.onError', ([operationID, error]) => {
		let handler = handlers.get(operationID)?.onError;
		if (!handler) return;
		let translatedError = new Error(error.message);
		Object.assign(translatedError, error);
		return handler(null, translatedError);
	});

	Zotero.Messaging.addMessageListener(
		'RemoteTranslate.translatorFallback',
		([operationID, oldTranslator, newTranslator]) => {
			let handler = handlers.get(operationID)?.onTranslatorFallback;
			if (!handler) return;
			return handler(oldTranslator, newTranslator);
		}
	);
};
