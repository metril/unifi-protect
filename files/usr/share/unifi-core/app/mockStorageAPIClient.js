import {EventEmitter} from 'events';
import {exec, execFile} from 'child_process';
import {readFileSync, realpathSync} from 'fs';

// Helper to run the system df command and parse srv space
function getSrvSpace() {
    return new Promise((resolve) => {
        exec('df -B1 /srv', (err, stdout) => {
            // Fallback default values (100 GB) if the command fails
            const fallback = {
                totalBytes: 100000000000, // 100 GB
                usedBytes: 15300000000,   // ~15.3 GB
                availBytes: 84700000000   // ~84.7 GB
            };

            if (err || ! stdout) {
                resolve(fallback);
                return;
            }

            const lines = stdout.trim().split('\n');
            if (lines.length < 2) {
                resolve(fallback);
                return;
            }

            const parts = lines[1].split(/\s+/);
            const totalBytes = parseInt(parts[1], 10);
            const usedBytes = parseInt(parts[2], 10);
            const availBytes = parseInt(parts[3], 10);

            resolve({
                totalBytes: isNaN(totalBytes) ? fallback.totalBytes : totalBytes,
                usedBytes: isNaN(usedBytes) ? fallback.usedBytes : usedBytes,
                availBytes: isNaN(availBytes) ? fallback.availBytes : availBytes
            });
        });
    });
}

// Invented two-disk layout, used while the real drive has never been read.
function fakeDiskSlots(space) {
    return {
        slotList: [
            {
                index: 1,
                state: 3, // SlotState.SLOT_STATE_PRESENT -> "PRESENT"
                disk: {
                    device: '/dev/sda',
                    status: 1, // DeviceHealthStatus.DEVICE_HEALTH_STATUS_HEALTHY -> "healthy"
                    info: {
                        smartInfo: {
                            type: 1,         // DiskType.DISK_TYPE_HDD -> "HDD"
                            protocol: 1,     // DiskProtocol.DISK_PROTOCOL_SATA -> "sata"
                            sectorFormat: 2, // DiskSectorFormat.DISK_SECTOR_FORMAT_512N -> "512n"
                            firmware: 'WD10FFBX',
                            model: 'WDC WD10EFAX-68KN9N0',
                            serial: 'WD-W1C2E3G4',
                            sizeBytes: space.totalBytes, // Matched dynamically with host srv size
                            hdd: {rpm: 5400},
                            sata: {version: 'SATA 3.0'}
                        },
                        smartAttr: {
                            hdd: {badSectorCount: 0},
                            powerOnHours: 12000,
                            temperatureCelsius: 32
                        },
                        raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                        assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED -> "assigned" (initialized)
                        abnormalInfo: {
                            riskReasonsList: [],
                            incompatibleReasonsList: []
                        }
                    },
                    stats: {},
                    identifier: 'wd-w1c2e3g4-identifier'
                }
            },
            {
                index: 2,
                state: 3, // SlotState.SLOT_STATE_PRESENT -> "PRESENT"
                disk: {
                    device: '/dev/sdb',
                    status: 1, // DeviceHealthStatus.DEVICE_HEALTH_STATUS_HEALTHY -> "healthy"
                    info: {
                        smartInfo: {
                            type: 1,         // DiskType.DISK_TYPE_HDD -> "HDD"
                            protocol: 1,     // DiskProtocol.DISK_PROTOCOL_SATA -> "sata"
                            sectorFormat: 2, // DiskSectorFormat.DISK_SECTOR_FORMAT_512N -> "512n"
                            firmware: 'WD10FFBX',
                            model: 'WDC WD10EFAX-68KN9N0',
                            serial: 'WD-W5F6G7H8',
                            sizeBytes: space.totalBytes, // Matched dynamically with host srv size
                            hdd: {rpm: 5400},
                            sata: {version: 'SATA 3.0'}
                        },
                        smartAttr: {
                            hdd: {badSectorCount: 0},
                            powerOnHours: 11950,
                            temperatureCelsius: 33
                        },
                        raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                        assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED -> "assigned" (initialized)
                        abnormalInfo: {
                            riskReasonsList: [],
                            incompatibleReasonsList: []
                        }
                    },
                    stats: {},
                    identifier: 'wd-w5f6g7h8-identifier'
                }
            }
        ]
    };
}

// --- Real disk identity and SMART for diskState ---------------------------
// Slot 1 reports the drive behind STORAGE_DISK, slot 2 is empty. unifi-core is
// unprivileged but may sudo /usr/sbin/smartctl, which passes -j calls to the
// real binary (/usr/sbin/smartctl.real).
const SMART_CACHE_MS = 5 * 60 * 1000; // SMART changes slowly
const LOG = '[mockStorageAPIClient]';

// DeviceHealthStatus / DiskRiskReason values from unifi/firmware/storage/v2
const HEALTH = {HEALTHY: 1, AT_RISK: 2, BROKEN: 3};
const RISK = {SMART_CHECK_FAILED: 1, TOO_MANY_BAD_SECTORS: 3, TOO_MANY_UNCORRECTABLE_SECTORS: 5};
const RISK_NAMES = {1: 'SMART check failed', 3: 'reallocated sectors', 5: 'pending/uncorrectable sectors'};

// Partition to whole disk: /dev/sda1 -> /dev/sda, /dev/nvme0n1p1 -> /dev/nvme0n1.
export function wholeDisk(path) {
    return path
        .replace(/^(\/dev\/(?:nvme\d+n\d+|mmcblk\d+))p\d+$/, '$1')
        .replace(/^(\/dev\/(?:s|h|v|xv)d[a-z]+)\d+$/, '$1');
}

function rawAttr(smart, id) {
    const attr = smart.ata_smart_attributes?.table?.find((a) => a.id === id);
    return Number(attr?.raw?.value) || 0;
}

export function parseSmart(smart, device, fallbackSize) {
    const passed = smart.smart_status?.passed !== false;
    const badSectors = rawAttr(smart, 5);                                 // Reallocated_Sector_Ct
    const uncorrectable = Math.max(rawAttr(smart, 197), rawAttr(smart, 198)); // Pending / Offline_Uncorrectable

    const riskReasons = [];
    if (! passed) riskReasons.push(RISK.SMART_CHECK_FAILED);
    if (badSectors > 0) riskReasons.push(RISK.TOO_MANY_BAD_SECTORS);
    if (uncorrectable > 0) riskReasons.push(RISK.TOO_MANY_UNCORRECTABLE_SECTORS);

    let status = HEALTH.HEALTHY;
    if (riskReasons.length) status = HEALTH.AT_RISK;
    if (! passed) status = HEALTH.BROKEN;

    return {
        device,
        status,
        riskReasons,
        passed,
        badSectors,
        uncorrectable,
        model: smart.model_name,
        serial: smart.serial_number || '',
        firmware: smart.firmware_version || '',
        sizeBytes: smart.user_capacity?.bytes || fallbackSize,
        ssd: smart.rotation_rate === 0, // a missing rate is not evidence of an SSD
        rpm: smart.rotation_rate || 0,
        sata: smart.sata_version?.string || '',
        ata: smart.ata_version?.string || '',
        temperature: smart.temperature?.current || 0,
        powerOnHours: smart.power_on_time?.hours || 0,
        errorLog: smart.ata_smart_error_log?.summary?.count || 0,
        readErrors: rawAttr(smart, 1),
    };
}

function realDiskSlots(disk) {
    return {
        slotList: [
            {
                index: 1,
                state: 3, // SlotState.SLOT_STATE_PRESENT
                disk: {
                    device: disk.device,
                    status: disk.status,
                    info: {
                        smartInfo: {
                            type: disk.ssd ? 2 : 1, // DiskType: 1 = HDD, 2 = SSD
                            protocol: 1,            // DiskProtocol.DISK_PROTOCOL_SATA
                            sectorFormat: 2,        // DiskSectorFormat.DISK_SECTOR_FORMAT_512N
                            firmware: disk.firmware,
                            model: disk.model,
                            serial: disk.serial,
                            sizeBytes: disk.sizeBytes,
                            ...(disk.ssd ? {} : {hdd: {rpm: disk.rpm}}),
                            sata: {version: disk.sata, ataVersion: disk.ata}
                        },
                        smartAttr: {
                            smartSelfAssessment: disk.passed,
                            temperatureCelsius: disk.temperature,
                            powerOnHours: disk.powerOnHours,
                            failedSmartRequestCount: 0,
                            smartErrorLogCount: disk.errorLog,
                            readErrorRate: disk.readErrors,
                            uncorrectableSectorCount: disk.uncorrectable,
                            hdd: {badSectorCount: disk.badSectors}
                        },
                        raidState: 2,       // DiskRaidState.DISK_RAID_STATE_ACTIVE
                        assignmentState: 3, // DiskAssignmentState.DISK_ASSIGNMENT_STATE_ASSIGNED
                        abnormalInfo: {
                            riskReasonsList: disk.riskReasons,
                            incompatibleReasonsList: []
                        }
                    },
                    stats: {},
                    identifier: {byId: `${disk.model}_${disk.serial}`.replace(/\s+/g, '_')}
                }
            },
            {index: 2, state: 1} // SlotState.SLOT_STATE_EMPTY_SLOT
        ]
    };
}

export function createDiskReader({
    run = execFile,
    readFile = readFileSync,
    realpath = realpathSync,
    srvSpace = getSrvSpace,
    now = Date.now,
    log = console
} = {}) {
    let checkedAt = null;
    let last = null;      // last real reading
    let workingType = null; // smartctl -d type that worked: '' (auto) or 'sat'
    let logged = null;
    let pending = null;

    // Whole disk behind STORAGE_DISK (see storage_disk.sh).
    function device() {
        let path = '/dev/sda';
        try {
            path = readFile('/etc/default/storage_disk', 'utf8').match(/^STORAGE_DISK=["']?([^\s"']+)/m)?.[1] ?? path;
        } catch {
            // keep default
        }
        try {
            path = realpath(path); // /dev/disk/by-id/... -> /dev/sdX
        } catch {
            // keep as written
        }
        return wholeDisk(path);
    }

    function smartctl(dev, type) {
        const args = ['-n', '/usr/sbin/smartctl', '-j', '-n', 'standby', '-i', '-H', '-A', '-l', 'error'];
        if (type) {
            args.push('-d', type);
        }
        args.push(dev);
        return new Promise((resolve) => {
            // The exit status is a bit mask, non-zero for many healthy drives: only the JSON decides.
            run('sudo', args, {timeout: 20000}, (err, stdout) => {
                try {
                    const smart = JSON.parse(stdout);
                    resolve(smart.model_name ? smart : null);
                } catch {
                    resolve(null);
                }
            });
        });
    }

    async function query(dev) {
        // Once a type has worked, stick to it, so a sleeping drive is not
        // replaced by the thinner answer of another type.
        if (workingType !== null) {
            return smartctl(dev, workingType);
        }
        let partial = null;
        // Auto-detect first; USB-SATA bridges usually need -d sat.
        for (const type of ['', 'sat']) {
            const smart = await smartctl(dev, type);
            if (smart?.ata_smart_attributes || smart?.nvme_smart_health_information_log) {
                workingType = type;
                return smart;
            }
            partial ??= smart?.smart_status ? smart : null;
        }
        return partial;
    }

    // Log only when the reported state changes.
    function logState(dev, disk) {
        const state = disk ? `${disk.status}:${disk.riskReasons.join(',')}` : 'unreadable';
        if (state === logged) {
            return;
        }
        logged = state;
        if (! disk) {
            log.warn(`${LOG} No SMART data from ${dev} (tried auto and -d sat); showing placeholder disks`);
            return;
        }
        const name = `${disk.model} (${disk.serial}) on ${dev}`;
        if (disk.status === HEALTH.HEALTHY) {
            log.log(`${LOG} Reporting ${name}: healthy`);
        } else {
            const word = disk.status === HEALTH.BROKEN ? 'BROKEN' : 'AT RISK';
            log.warn(`${LOG} Reporting ${name}: ${word} (${disk.riskReasons.map((r) => RISK_NAMES[r]).join(', ')})`);
        }
    }

    async function refresh() {
        const dev = device();
        const smart = await query(dev);
        if (smart) {
            last = parseSmart(smart, dev, (await srvSpace()).totalBytes);
        }
        // Otherwise the drive is asleep or the query failed: keep the last reading.
        checkedAt = now();
        logState(dev, last);
    }

    return {
        async slotList() {
            if (checkedAt === null || now() - checkedAt >= SMART_CACHE_MS) {
                pending ??= refresh().finally(() => {
                    pending = null;
                });
                await pending;
            }
            return last ? realDiskSlots(last) : fakeDiskSlots(await srvSpace());
        }
    };
}

const defaultDiskReader = createDiskReader();

// Helper to mimic gRPC response format
class MockGrpcResponse {
    constructor(data) {
        this._data = data;
    }

    toObject() {
        return this._data;
    }
}

// How often streams built from a data function re-send, like the real
// server-streaming calls. Without this, values freeze at unifi-core startup.
const REFRESH_INTERVAL_MS = 30000;

// Mimics a gRPC ReadableStream. `data` is an object, a Promise, or a function
// returning either; a function is called again every REFRESH_INTERVAL_MS.
class MockGrpcStream extends EventEmitter {
    constructor(methodName, data) {
        super();
        this.methodName = methodName;
        this.cancelled = false;
        this.timer = null;

        let busy = false;
        let sent = false;
        const send = () => {
            if (busy || this.cancelled) {
                return;
            }
            busy = true;
            new Promise((resolve) => resolve(typeof data === 'function' ? data() : data))
                .then((value) => {
                    this.emitData(value);
                    sent = true;
                })
                .catch((err) => {
                    // A failed refresh keeps the stream alive with the values already sent.
                    if (sent) {
                        console.warn(`[mockStorageAPIClient] ${methodName} refresh failed: ${err.message}`);
                    } else {
                        clearInterval(this.timer);
                        this.emitError(err);
                    }
                })
                .finally(() => {
                    busy = false;
                });
        };

        if (typeof data === 'function') {
            this.timer = setInterval(send, REFRESH_INTERVAL_MS);
            this.timer?.unref?.();
        }
        send();
    }

    cancel() {
        clearInterval(this.timer);
        if (! this.cancelled) {
            this.cancelled = true;
            this.emit('close');
            this.emit('cancelled');
        }
    }

    getPeer() {
        return '127.0.0.1:50051';
    }

    emitData(data) {
        if (! this.cancelled) {
            this.emit('data', new MockGrpcResponse(data));
        }
    }

    emitError(err) {
        if (! this.cancelled) {
            this.emit('error', err);
        }
    }
}

export class StorageAPIClient {
    constructor(address, credentials, options) {
        this.address = address;
        this.credentials = credentials;
        this.options = options;
        this.activeStreams = new Map();
        this.diskReader = options?.diskReader ?? defaultDiskReader;
        this.srvSpace = options?.srvSpace ?? getSrvSpace;
    }

    _createStream(methodName, data) {
        const stream = new MockGrpcStream(methodName, data);
        this.activeStreams.set(methodName, stream);
        stream.on('close', () => this.activeStreams.delete(methodName));
        return stream;
    }

    // --- Mocked gRPC Endpoints ---

    spaceState(request) {
        const data = () => this.srvSpace().then((space) => ({
            spaceList: [
                {
                    device: 'md3',
                    type: 1,  // SpaceType.SPACE_TYPE_DATA -> "data"
                    state: 2, // SpaceState.SPACE_STATE_HEALTHY -> "healthy"
                    info: {
                        filesystem: {
                            uuid: 'a8ca30a1-8742-45e0-a9fe-a901f4c7be21',
                            type: 1,        // FilesystemType.FILESYSTEM_TYPE_EXT4 -> "EXT4"
                            mountPoint: '/srv',
                            mountStatus: 1, // FilesystemMountStatus.FILESYSTEM_MOUNT_STATUS_MOUNTED -> "MOUNTED"
                            totalBytes: space.totalBytes,
                            usedBytes: space.usedBytes,
                            systemReservedBytes: Math.round(space.totalBytes * 0.01) // 1% reserved
                        },
                        raidList: [
                            {
                                device: 'md3',
                                state: 1, // RaidState.RAID_STATE_HEALTHY -> "HEALTHY"
                                info: {
                                    uuid: 'raid-uuid-12345',
                                    syncAction: 1, // RaidSyncAction.RAID_SYNC_ACTION_NONE -> "NONE"
                                    currentLevel: 1, // RaidLevel.RAID_LEVEL_1 -> "1" (RAID 1)
                                    configuredLevel: 1,
                                    expectedParityCount: 1,
                                    sizeKilobytes: Math.round(space.totalBytes / 1024),
                                    actionProgressPercent: 100,
                                    actionCompleteEstimateSeconds: 0
                                },
                                members: {
                                    expectedCount: 2,
                                    maxConfiguredCount: 2,
                                    namesList: ['sda', 'sdb'],
                                    size: space.totalBytes
                                }
                            }
                        ],
                        pool: null,
                        cache: null,
                        issuesList: []
                    }
                }
            ]
        }));

        return this._createStream('spaceState', data);
    }

    diskState(request) {
        return this._createStream('diskState', () => this.diskReader.slotList());
    }

    flashState(request) {
        return this._createStream('flashState', {
            slotList: [
                {
                    index: 0,
                    state: 3,
                    disk: {
                        device: '/dev/mmcblk0',
                        status: 1,
                        info: {
                            smartInfo: {
                                type: 2,
                                protocol: 2,
                                sectorFormat: 2,
                                firmware: 'EMMC-1.0',
                                model: 'eMMC 16GB',
                                serial: 'EMMC-SERIAL-0',
                                sizeBytes: 16000000000,
                                sata: null
                            },
                            smartAttr: {
                                ssd: {lifespanPercent: 98},
                                powerOnHours: 42000,
                                temperatureCelsius: 38
                            },
                            raidState: 1,
                            assignmentState: 3,
                            abnormalInfo: null
                        }
                    }
                }
            ]
        });
    }

    cacheSlotState(request) {
        return this._createStream('cacheSlotState', {slotList: []});
    }

    storageSettings(request) {
        return this._createStream('storageSettings', {
            setting: {
                mode: 1,
                global: {
                    raid: {
                        level: 1,
                        useRaidHotSpare: {value: false}
                    },
                    enclosureSettingOverridesList: []
                }
            }
        });
    }

    sDCardState(request) {
        return this._createStream('sDCardState', {
            slotList: [
                {
                    index: 1,
                    state: 3,
                    sdcard: {
                        status: 1,
                        info: {
                            sizeBytes: 128000000000,
                            notSupportedReasonsList: []
                        }
                    }
                }
            ]
        });
    }
}
