/**
 * The sync proxy can read credentials and contacts, so no path may connect
 * before the user has accepted that.
 */
import { describe, it, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { ICloudTestController } from '../../src/ui/ICloudTestController.js';
import { EventBus } from '../../src/utils/EventBus.js';

function createController(consented) {
    const elements = { 'icloud-proxy-consent': { checked: consented } };
    global.document = { getElementById: id => elements[id] || null };
    global.localStorage = { getItem: () => 'true', setItem() {}, removeItem() {} };

    const controller = Object.create(ICloudTestController.prototype);
    controller.eventBus = new EventBus();
    controller.log = jest.fn();
    controller.iCloudSyncService = {
        initialize: jest.fn(async () => ({ success: true })),
        startAutoSync: jest.fn()
    };
    controller.credentialUI = {
        getStoredCredentials: jest.fn(async () => ({
            success: true,
            credentials: { username: 'a@icloud.com', password: 'app-password' }
        }))
    };
    return controller;
}

describe('iCloud proxy consent', () => {
    let originalDocument, originalLocalStorage;

    beforeEach(() => {
        originalDocument = global.document;
        originalLocalStorage = global.localStorage;
    });

    afterEach(() => {
        global.document = originalDocument;
        global.localStorage = originalLocalStorage;
    });

    it('without consent, neither auto-resume nor manual actions get credentials', async () => {
        const controller = createController(false);
        const toast = jest.fn();
        controller.eventBus.on('ui:showToast', toast);

        await controller.attemptAutoResume();
        expect(await controller.getCredentials()).toBeNull();

        expect(controller.iCloudSyncService.initialize).not.toHaveBeenCalled();
        expect(controller.credentialUI.getStoredCredentials).not.toHaveBeenCalled();

        controller.eventBus.emit('database:authenticated', {});
        expect(toast).toHaveBeenCalledTimes(1);
    });

    it('with consent, auto-resume connects from stored credentials', async () => {
        const controller = createController(true);

        await controller.attemptAutoResume();

        expect(controller.iCloudSyncService.initialize)
            .toHaveBeenCalledWith({ email: 'a@icloud.com', password: 'app-password' });
        expect(controller.iCloudSyncService.startAutoSync).toHaveBeenCalled();
    });
});
