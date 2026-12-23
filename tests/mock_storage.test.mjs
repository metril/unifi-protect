// Unit tests for the mocked storage API: stubbed commands, mocked timers, no sudo.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import {copyFileSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

// The source is ESM in a .js file with no package.json: load a .mjs copy.
const dir = mkdtempSync(join(tmpdir(), 'mock-storage-'));
after(() => rmSync(dir, {recursive: true, force: true}));
const copy = join(dir, 'client.mjs');
copyFileSync(fileURLToPath(new URL('../files/usr/share/unifi-core/app/mockStorageAPIClient.js', import.meta.url)), copy);
const {StorageAPIClient, createDiskReader, wholeDisk} = await import(pathToFileURL(copy));

const flush = () => new Promise((resolve) => setImmediate(resolve));
const space = async () => ({totalBytes: 1000, usedBytes: 100, availBytes: 900});

function smartJson({passed = true, attrs = {}, ...extra} = {}) {
    return {
        model_name: 'ACME Disk',
        serial_number: 'S1',
        rotation_rate: 7200,
        user_capacity: {bytes: 4000},
        smart_status: {passed},
        ata_smart_attributes: {table: Object.entries(attrs).map(([id, value]) => ({id: Number(id), raw: {value}}))},
        ...extra
    };
}

const STANDBY = {smartctl: {messages: [{string: 'Device is in STANDBY mode, exit(2)'}]}};

// answer(args) returns the JSON smartctl would print, or null for garbage.
function reader(answer, {disk = '/dev/sda1', realpath = (p) => p} = {}) {
    const calls = [];
    const logs = [];
    let time = 0;
    const r = createDiskReader({
        run: (cmd, args, opts, cb) => {
            calls.push([cmd, ...args]);
            const out = answer(args);
            cb(null, out ? JSON.stringify(out) : 'nonsense');
        },
        readFile: () => `#!/bin/bash\nSTORAGE_DISK=${disk}\n`,
        realpath,
        srvSpace: space,
        now: () => time,
        log: {log: (m) => logs.push(m), warn: (m) => logs.push(m)}
    });
    const slots = async () => (await r.slotList()).slotList;
    return {slots, calls, logs, advance: (ms) => (time += ms)};
}

test('partitions are stripped', () => {
    assert.equal(wholeDisk('/dev/sda1'), '/dev/sda');
    assert.equal(wholeDisk('/dev/sdab12'), '/dev/sdab');
    assert.equal(wholeDisk('/dev/nvme0n1p1'), '/dev/nvme0n1');
    assert.equal(wholeDisk('/dev/nvme0n1'), '/dev/nvme0n1');
    assert.equal(wholeDisk('/dev/mmcblk0p1'), '/dev/mmcblk0');
    assert.equal(wholeDisk('/dev/md0'), '/dev/md0');
});

test('healthy drive: real slot 1, empty slot 2, symlink resolved, cached', async () => {
    const t = reader(() => smartJson(), {disk: '/dev/disk/by-id/usb-x-part1', realpath: () => '/dev/sdc1'});
    const [one, two] = await t.slots();
    assert.equal(one.disk.device, '/dev/sdc');
    assert.equal(one.disk.status, 1);
    assert.equal(one.disk.info.smartInfo.model, 'ACME Disk');
    assert.deepEqual(one.disk.info.smartInfo.hdd, {rpm: 7200});
    assert.deepEqual(two, {index: 2, state: 1});
    assert.deepEqual(t.calls, [['sudo', '-n', '/usr/sbin/smartctl', '-j', '-n', 'standby', '-i', '-H', '-A',
        '-l', 'error', '/dev/sdc']]);
    await t.slots();
    assert.equal(t.calls.length, 1);
    assert.equal(t.logs.length, 1);
});

test('USB bridge: falls back to -d sat and remembers it', async () => {
    const t = reader((args) => (args.includes('sat') ? smartJson() : null));
    await t.slots();
    assert.equal(t.calls.length, 2);
    t.advance(6 * 60 * 1000);
    await t.slots();
    assert.equal(t.calls.length, 3);
    assert.ok(t.calls[2].includes('sat'));
});

test('failed SMART is BROKEN', async () => {
    const [one] = await reader(() => smartJson({passed: false})).slots();
    assert.equal(one.disk.status, 3);
    assert.deepEqual(one.disk.info.abnormalInfo.riskReasonsList, [1]);
});

for (const [id, reason] of [[5, 3], [197, 5], [198, 5]]) {
    test(`attribute ${id} above zero is AT_RISK`, async () => {
        const [one] = await reader(() => smartJson({attrs: {[id]: 2}})).slots();
        assert.equal(one.disk.status, 2);
        assert.deepEqual(one.disk.info.abnormalInfo.riskReasonsList, [reason]);
    });
}

test('SSD only when rotation_rate is 0, not when missing', async () => {
    const [ssd] = await reader(() => smartJson({rotation_rate: 0})).slots();
    assert.equal(ssd.disk.info.smartInfo.type, 2);
    const [unknown] = await reader(() => smartJson({rotation_rate: undefined})).slots();
    assert.equal(unknown.disk.info.smartInfo.type, 1);
});

test('unreadable drive: placeholder disks, logged once', async () => {
    const t = reader(() => null);
    const slots = await t.slots();
    assert.deepEqual(slots.map((s) => s.disk.device), ['/dev/sda', '/dev/sdb']);
    t.advance(6 * 60 * 1000);
    await t.slots();
    assert.equal(t.logs.length, 1);
});

test('sleeping drive keeps the last real reading', async () => {
    let asleep = false;
    const t = reader(() => (asleep ? STANDBY : smartJson()));
    await t.slots();
    asleep = true;
    t.advance(6 * 60 * 1000);
    const [one] = await t.slots();
    assert.equal(one.disk.info.smartInfo.serial, 'S1');
    assert.equal(t.calls.length, 2);
    assert.equal(t.logs.length, 1);
});

function open(t, data) {
    t.mock.timers.enable({apis: ['setInterval']});
    const stream = new StorageAPIClient()._createStream('test', data);
    const seen = [];
    const errors = [];
    stream.on('data', (d) => seen.push(d.toObject()));
    stream.on('error', (e) => errors.push(e));
    const tick = async () => {
        t.mock.timers.tick(30000);
        await flush();
    };
    return {stream, seen, errors, tick};
}

test('stream refreshes, survives a failed refresh, stops on cancel', async (t) => {
    t.mock.method(console, 'warn', () => {});
    let n = 0;
    const {stream, seen, errors, tick} = open(t, async () => {
        if (++n === 2) throw new Error('boom');
        return {n};
    });
    await flush();
    await tick();
    await tick();
    assert.deepEqual(seen, [{n: 1}, {n: 3}]);
    assert.deepEqual(errors, []);
    stream.cancel();
    await tick();
    assert.equal(n, 3);
    assert.equal(seen.length, 2);
});

test('slow refreshes never overlap, nothing is emitted after cancel', async (t) => {
    const pending = [];
    const {stream, seen, tick} = open(t, () => new Promise((resolve) => pending.push(resolve)));
    await tick();
    await tick();
    assert.equal(pending.length, 1);
    stream.cancel();
    pending[0]({});
    await flush();
    assert.deepEqual(seen, []);
});

test('spaceState and diskState streams refresh', async (t) => {
    t.mock.timers.enable({apis: ['setInterval']});
    let spaceCalls = 0;
    let diskCalls = 0;
    const client = new StorageAPIClient('', null, {
        srvSpace: () => (spaceCalls++, space()),
        diskReader: {slotList: async () => (diskCalls++, {slotList: []})}
    });
    const streams = [client.spaceState(), client.diskState()];
    await flush();
    t.mock.timers.tick(30000);
    await flush();
    streams.forEach((s) => s.cancel());
    assert.deepEqual([spaceCalls, diskCalls], [2, 2]);
});
