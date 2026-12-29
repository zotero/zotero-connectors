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
 * Drives the progress window when it's displayed in the extension button popup on pages where
 * the in-page progress window can't be injected (Firefox PDFs and CSP-sandboxed pages), taking
 * the role of progressWindow_inject.js. The save itself runs in the background page
 * (Zotero.ProgressWindowPopup in saveWithExtensionPopup.js), so that it continues if the popup
 * is closed, and reopening the popup shows the same save.
 */
Zotero.ProgressWindowPopupView = new function () {
	var tabId;
	var closeTimeoutID;
	var closeOnLeave = false;
	var hovering = false;
	var closeTimerDisabled = false;
	// Whether the target selector is hidden
	var isReadOnly = true;
	var syncDelayIntervalID;
	var shownTarget;
	var userUpdated = false;
	
	this.init = async function (popupTabId) {
		tabId = popupTabId;
		Zotero.isProgressWindowPopup = true;
		document.documentElement.classList.add('is-popup');
		
		// The ProgressWindow component sends its messages to progressWindow_inject.js in the page.
		// Handle them here instead.
		Zotero.Messaging.sendMessage = async function (name, data) {
			let handler = handlers[name.replace(/^progressWindowIframe\./, '')];
			return handler && handler(data);
		};
		
		window.addEventListener('unload', () => setReadOnly(true));
		
		try {
			await showSave();
		}
		catch (e) {
			// E.g. the tab was closed or navigated away
			Zotero.debug(`ProgressWindowPopupView: Closing the popup: ${e.message}`);
			window.close();
		}
	};
	
	async function showSave() {
		// Firefox preloads the button popup on mousedown before the click completes; wait until
		// the popup is actually shown and focused so a cancelled press doesn't start a save.
		if (Zotero.isFirefox && !document.hasFocus()) {
			await new Promise(resolve => window.addEventListener('focus', resolve, { once: true }));
		}
		let session = await Zotero.ProgressWindowPopup.getSession(tabId);
		let wasDone = session.done;
		let reopened = session.reopened;
		showItems(session);
		await updateHeadline(session);
		if (!wasDone) {
			session = await Zotero.ProgressWindowPopup.waitForSave(tabId, session.sessionID);
			showItems(session);
			// The page might have been saved somewhere else than initially shown, e.g. if the
			// selected library was read-only
			let targetChanged = !session.attachToCurrentItem && !session.error && !userUpdated
				&& (!shownTarget || shownTarget.id != session.target?.id);
			if (session.savedToServer || targetChanged) {
				await updateHeadline(session);
			}
		}
		
		if (session.error) {
			sendToProgressWindow('addError', [session.error]);
		}
		else {
			sendToProgressWindow('willHide');
		}
		// Close automatically when a save finishes while open or on initial open, and when the
		// mouse leaves it after that, like the in-page progress window. When reopening a finished
		// save, only close when the mouse leaves.
		if (!wasDone || !reopened || session.error) {
			startCloseTimer(session.error ? 8000 : 3000);
		}
		closeOnLeave = 2500;
	}
	
	const handlers = {
		async updated(data) {
			if (isReadOnly) return;
			stopCloseTimer();
			userUpdated = true;
			let result;
			try {
				result = await Zotero.ProgressWindowPopup.updateSession(tabId, data);
			}
			catch (e) {
				Zotero.debug(`ProgressWindowPopupView: Update failed: ${e.message}`);
			}
			if (!result?.success && !isReadOnly) {
				setReadOnly(true);
				sendToProgressWindow('makeReadOnly', [result?.target || shownTarget]);
			}
		},
		close() {
			window.close();
		},
		mouseenter() {
			hovering = true;
			stopCloseTimer();
		},
		mouseleave() {
			hovering = false;
			if (closeOnLeave) {
				startCloseTimer(closeOnLeave);
			}
		},
		disableCloseTimer() {
			closeTimerDisabled = true;
			stopCloseTimer();
		},
		enableCloseTimer() {
			closeTimerDisabled = false;
		}
	};
	
	function sendToProgressWindow(name, data) {
		return Zotero.Messaging.receiveMessage([`progressWindowIframe.${name}`, data]);
	}
	
	function showItems(session) {
		for (let item of session.items) {
			sendToProgressWindow('updateProgress', [item.id, item]);
		}
	}
	
	/**
	 * Show the save target in the headline, with a selector if it can be changed
	 */
	async function updateHeadline(session) {
		let done = session.reopened && session.done && !session.error;
		if (session.attachToCurrentItem) {
			shownTarget = null;
			setReadOnly(true);
			sendToProgressWindow('changeHeadline', [
				Zotero.getString(
					done ? 'progressWindow_attachedTo' : 'progressWindow_attachingTo',
					ZOTERO_CONFIG.CLIENT_NAME
				)
			]);
			return;
		}
		let response = null;
		if (!session.savedToServer) {
			response = await Zotero.ProgressWindowPopup.getTargets(tabId);
		}
		// If the client isn't available, PDFs are saved to the server, unless already saved to the
		// client
		if (session.savedToServer || (!response && !session.done && session.isPDF)) {
			shownTarget = null;
			setReadOnly(true);
			sendToProgressWindow('changeHeadline', [
				Zotero.getString(done ? 'progressWindow_savedToOnlineLibrary' : 'progressWindow_savingToOnlineLibrary')
			]);
			return;
		}
		
		shownTarget = response?.target || session.target;
		let headline = Zotero.getString(done ? 'progressWindow_savedTo' : 'progressWindow_savingTo');
		if (!shownTarget || !response?.targets.some(t => t.id == shownTarget.id)) {
			setReadOnly(true);
			sendToProgressWindow('changeHeadline', [
				headline,
				// If we don't know the target (yet), just show that we're saving to Zotero
				shownTarget || { id: 'L', name: ZOTERO_CONFIG.CLIENT_NAME },
				null
			]);
			return;
		}
		
		setReadOnly(false);
		sendToProgressWindow('changeHeadline', [headline, shownTarget, response.targets, response.tags]);
		// Restore changes made in a previous popup for this save
		if (session.userUpdate) {
			sendToProgressWindow('restoreUserInput', session.userUpdate);
		}
	}
	
	function setReadOnly(readOnly) {
		isReadOnly = readOnly;
		clearInterval(syncDelayIntervalID);
		if (readOnly) return;
		// Delay syncs while the target can be changed. See showFrame() in progressWindow_inject.js.
		syncDelayIntervalID = setInterval(() => {
			if (document.hidden) return;
			Zotero.Connector.callMethod("delaySync", {}).catch(() => {});
		}, 7500);
	}
	
	function startCloseTimer(delay) {
		if (hovering || closeTimerDisabled) return;
		stopCloseTimer();
		closeTimeoutID = setTimeout(() => window.close(), delay);
	}
	
	function stopCloseTimer() {
		clearTimeout(closeTimeoutID);
	}
};
