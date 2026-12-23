# unifi-protect

This runs UniFi Protect in a privileged Docker container built from Ubiquiti's UNVR firmware. It is unofficial and runs on arm64 hosts only.

## Before you start

You need:

- Docker with Compose on an arm64 host.
- A free IP address on your LAN, and the MAC address you want the container to use.
- A directory on the host for the data.
- The disk that holds that data. Its device name goes in `STORAGE_DISK` (default `/dev/sda`), and it must exist.
- An external Docker network named `traefik-proxy`. It is required even if you do not use Traefik:

```sh
docker network create traefik-proxy
```

## Quick start

1. Get the two files:

   ```sh
   mkdir unifi-protect && cd unifi-protect
   curl -fsSLO https://raw.githubusercontent.com/metril/unifi-protect/main/compose/compose.yaml
   curl -fsSL -o .env https://raw.githubusercontent.com/metril/unifi-protect/main/compose/.env.example
   ```

2. Edit `.env`. Set every [required setting](#settings), and set `LAN_SUBNET_PREFIX` to match your LAN.

   ```sh
   nano .env
   ```

3. Start the container:

   ```sh
   docker compose up -d
   ```

4. Wait until the status is `healthy`. The first start can take up to 10 minutes.

   ```sh
   watch docker inspect -f '{{.State.Health.Status}}' unifi-protect
   ```

5. Open `https://<UNVR_IP>`. With a macvlan network, the Docker host itself cannot reach this address, so use another machine.

## Settings

Required:

| Variable | Meaning | Example |
|---|---|---|
| `STORAGE_PATH` | Absolute host path that holds `srv/`, `data/` and `persistent/` | `/opt/unifi-protect/storage` |
| `UNVR_IP` | LAN IP of the container | `192.168.1.9` |
| `LAN_SUBNET` | LAN subnet | `192.168.1.0/24` |
| `LAN_GATEWAY` | LAN gateway | `192.168.1.1` |
| `MACVLAN_PARENT` | Host network interface | `eth0` |
| `MAC_ADDRESS` | Fixed MAC. The device identity comes from it, so do not change it later. | `02:42:c0:a8:01:09` |

Optional:

| Variable | Meaning | Default |
|---|---|---|
| `IMAGE` | Image to run | `ghcr.io/metril/unifi-protect:stable` |
| `LAN_SUBNET_PREFIX` | First three octets of the LAN, used to name the network interfaces. Empty leaves them unchanged. | empty (`192.168.1` in `.env.example`) |
| `STORAGE_DISK` | Host disk passed to the container | `/dev/sda` |
| `DEVICE` | Device model: `UNVR` or `UNVR_PRO` | `UNVR` |
| `UNVR_HOSTNAME` | Container hostname | `UNVR` |
| `TRAEFIK_ENABLE` | Route through Traefik | `false` |
| `TRAEFIK_HOST` | Traefik host name | `protect.example.com` |
| `DEBUG` | Debug logging | `false` |

## Updating and rolling back

To update:

```sh
docker compose pull && docker compose up -d
```

Image tags:

| Tag | Meaning |
|---|---|
| `stable` | Latest build |
| `previous` | Last build with a different Protect or firmware version |
| `<protect-version>` | Moves if that version is rebuilt |
| `sha-<short>` | One exact build |

In-app auto-update is switched off. Versions change only through the image.

### Backups

On the first start after the Protect or firmware version changes, the container backs up:

- `/data/postgresql`
- `/srv/postgresql`
- `/data/unifi-core`
- `/persistent`

Recordings are not included. A rebuild with the same versions takes no backup.

Backups are in `STORAGE_PATH/data/backups/<old-version>-<date>-<time>/`. The last 2 are kept. If there is not enough free space, the database and Protect services do not start.

### Restore

This restores a backup and runs the matching older image. Changes made since the backup are lost.

1. Stop the container:

   ```sh
   docker compose down
   ```

2. In `.env`, set `IMAGE` to the older image, for example `ghcr.io/metril/unifi-protect:previous`.

3. Open a root shell and set your values:

   ```sh
   sudo -s
   S=/opt/unifi-protect/storage                 # your STORAGE_PATH
   IMG=ghcr.io/metril/unifi-protect:previous    # same as IMAGE
   ls "$S/data/backups"
   B="$S/data/backups/<folder-you-chose>"
   ```

4. Check that the image matches the backup. The version printed here should equal the start of the backup folder name:

   ```sh
   docker pull "$IMG"
   docker run --rm --entrypoint cat "$IMG" /etc/unifi-protect-image-version
   ```

5. Move the current directories aside, then copy the backup back with ownership preserved:

   ```sh
   A="$S/before-restore-$(date +%Y%m%d-%H%M%S)"
   for d in data/postgresql srv/postgresql data/unifi-core persistent; do
     [ -e "$B/$d" ] || continue
     if [ -e "$S/$d" ]; then mkdir -p "$A/$(dirname "$d")" && mv "$S/$d" "$A/$d"; fi
     cp -a "$B/$d" "$S/$d"
   done
   ```

6. Set the version marker to the image you are about to run. Without this step, the container sees a version change and makes another backup under the wrong version name, which can push out an older good one.

   ```sh
   docker run --rm --entrypoint cat "$IMG" /etc/unifi-protect-image-version > "$S/data/.image-version"
   exit
   ```

7. Start the container:

   ```sh
   docker compose up -d
   ```

Delete the `before-restore-*` directory once you are satisfied.

## Moving from an older image

1. Stop the old container.
2. Make a cold backup:

   ```sh
   cd /path/to/storage
   sudo tar czf ~/unifi-protect-cold.tgz data persistent srv/postgresql
   ```

3. Set `STORAGE_PATH` to the same directory.
4. Keep the same IP, MAC, `DEVICE` and hostname (`UNVR_HOSTNAME`).
5. Start the new container. If it finds existing data, it backs it up first.
6. Check login, cameras and recordings.

To go back to the old image, restore the cold backup with both containers stopped. Also delete `data/.image-version`, so that a later move takes a new backup.

## Storage page

- Space used and free is real and refreshes every 30 seconds.
- The RAID layout is invented.
- Slot 1 shows your real `STORAGE_DISK` drive when its SMART data is readable (SATA or USB-SATA). Slot 2 is empty.
- If SMART data cannot be read, the page shows two invented healthy drives. Do not trust the health status then.
- Any reallocated or pending sector shows the drive as "at risk".

To check whether SMART can be read (replace `/dev/sda` with your `STORAGE_DISK`):

```sh
docker exec unifi-protect smartctl.real -j -i -H -A -d sat /dev/sda
```

Also monitor the disk on the host.

## Development

```sh
pip install -r requirements-dev.txt
pytest -n auto -m "not container" tests/
node --test tests/mock_storage.test.mjs
IMAGE=<image> OLD_IMAGE=<older-image> pytest -n auto -m container tests/test_container.py
```

Container tests need Docker and arm64. `OLD_IMAGE` is only needed for the upgrade test.

| Workflow | What it does |
|---|---|
| `update` | Daily: picks Ubiquiti releases at least 3 days old, builds, tests, publishes and commits `versions.json`. A failure opens an issue, which closes after a later success. |
| `build` | Builds and tests on pull requests and `main`; publishes from `main`. |
| `upstream-watch` | Weekly: watches the repository in the Actions secret `UPSTREAM_REPO` (and optionally the PR in the variable `UPSTREAM_PR`) and keeps one issue open for changes. Skipped if unset. |
| `ghcr-cleanup` | Weekly: removes untagged images from GHCR. |

Optional settings: the `SYNC_TOKEN` secret (a token that may push to a protected `main`) and the `OLD_IMAGE_FALLBACK` variable (image for the upgrade test when `stable` cannot be pulled).

## Licence

No use without permission; see [LICENSE](LICENSE). Third-party files adapted here and Ubiquiti's software are not covered and remain under their owners' terms. This is not an official Ubiquiti product.
