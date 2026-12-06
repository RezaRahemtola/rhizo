# Rhizo enclave (Aleph V-PROGRAM)

The enclave workload is an ext4 image for the Aleph `aleph.exec/1` runtime. The image is the
root filesystem of the guest; its `/sbin/init` ([init.sh](init.sh)) runs as PID 1 and execs
`node --enable-source-maps /app/dist/tee.js`. The guest's attested endpoint proxies to
`127.0.0.1:8080`.

| File | Role |
|---|---|
| `flake.nix` / `flake.lock` | Builds the image from this repo's source; nixpkgs is pinned in the lock |
| `init.sh` | PID 1: mounts, firewall reply rules, loads `beta.env`, execs node |
| `beta.env` | Public configuration, baked into the image (and so into the measurement) |
| `deploy.sh` | Builds and publishes the V-PROGRAM; runs on the deploy host |

## Image contents

- Rhizo built with `node scripts/build.mjs` (`dist/index.js`, `dist/tee.js`, `dist/tee-proxy.js`, `dist/schema.sql`),
  pnpm dependencies fetched from `pnpm-lock.yaml` by a fixed-output derivation (`fetchPnpmDeps`).
  Changing the lockfile requires a new `hash` in `flake.nix`: set it to `""`, build, and copy the
  hash Nix reports.
- `better-sqlite3`, compiled from source against the image's Node (no npm prebuilds).
- Node.js 26 (`nodejs_26` from nixpkgs), `snpguest`, `nftables`, coreutils, util-linux, bash,
  the Mozilla CA bundle at `/etc/ssl`.
- `/etc/resolv.conf` with 8.8.8.8 and 8.8.4.4; `/app/beta.env`.

The source that enters the build is limited to `package.json`, `pnpm-lock.yaml`,
`pnpm-workspace.yaml`, `web/package.json`, `scripts/build.mjs`, `src/`, plus `tee/init.sh` and
`tee/beta.env`. Nothing else in the repo affects the image.

## Build

On any x86_64 Linux host with Nix (flakes enabled):

```sh
nix build ./tee#workload        # from a git checkout of the repo
sha256sum result
```

The build is reproducible: the same commit gives a byte-identical image
(`nix build ./tee#workload --rebuild` checks it). In a git checkout, Nix only sees tracked files,
so commit (or at least `git add`) new source files before building.

## Deploy

On the deploy host (`aleph` CLI with a funded credit account), from a git clone of the repo:

1. Fill `ALEPH_CREDITS_OWNER` (the address that receives the agent's compute credits) and
   `OWNER_ADDRESSES` (comma-separated funding addresses) in `tee/beta.env`, then commit it.
2. Push that commit to `origin`: a measurement only proves something if anyone can rebuild the
   image from public source. `deploy.sh` refuses a commit that no `origin` branch contains.
3. On the deploy host, check out exactly that commit (`git clone` / `git fetch && git checkout
   <commit>`, or `git bundle` when the host cannot reach the remote). Do not copy a plain tree.
4. Run `tee/deploy.sh <name>`. The name is required and is shown by `aleph vprogram list`.

`deploy.sh` uses the `aleph` CLI's active account (no `--account`). It refuses to run when
`ALEPH_CREDITS_OWNER` is not an address, when `OWNER_ADDRESSES` is empty (funding transfers would be
booked as revenue), when the active account (`aleph account show --json`, `.address`) is not
`ALEPH_CREDITS_OWNER` (case-insensitive), when the repo is not a
git checkout, when `HEAD` is on no branch of `origin` (after a `git fetch`; `DEPLOY_REMOTE` names
another remote), or when any build input (`package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
`web/package.json`, `scripts/build.mjs`, `src/`, `tee/`) has uncommitted or untracked changes.

The script builds the image, then runs
`aleph vprogram create <name> --workload <image> --vcpus 1 --memory 2048 --crn 685ad7a7c344 --wait 1200 --json`,
`aleph vprogram show <hash> --json`, and reads the message itself from the Aleph API
(`ALEPH_API_URL`, default `https://api2.aleph.im`). It prints the commit, the image sha256, the item
hash, the attested endpoint, the launch measurements, the workload and hash-tree STORE messages
with their file hashes and download URLs, and the dm-verity roothash, and keeps them (commit and
image hash in `<stamp>-source.txt`, raw CLI and API JSON next to it) under `tee/deployments/`.
It then checks the message's `sender` field (as the Aleph API returns it) and exits non-zero, after
printing the item hash, when it is not `ALEPH_CREDITS_OWNER` or cannot be read: delete that
V-PROGRAM before using it. The owner is baked into the measured image and served at `/api/tee` as
`alephOwner`; the browser check requires the V-PROGRAM sender to equal it.

### Attesting proxy

The proxy (`src/tee-proxy`) verifies the enclave over RA-TLS and forwards `beta-api.rhizo.reza.dev`
to it. It runs from the repo's root `Dockerfile` image (`NODE_ENV=production`), built with
`docker build .`, started with `node --enable-source-maps dist/tee-proxy.js` behind Traefik.

| Env | Value |
|---|---|
| `TEE_VPROGRAM_HASH` | the item hash `deploy.sh` printed (required) |
| `TEE_SOURCE_COMMIT` | `commit=` of `<stamp>-source.txt`, 40 hex (required in production) |
| `TEE_IMAGE_SHA256` | `image_sha256=` of `<stamp>-source.txt`, 64 hex (required in production) |
| `PORT` | listen port, default 3000 |
| `CORS_ORIGINS` | comma-separated, default `https://rhizo.reza.dev` |
| `TEE_TCB_FLOOR` | optional `bootloader=N,tee=N,snp=N,microcode=N[,fmc=N]`; replaces the default `9,0,21,84` |
| `ALEPH_API_URL`, `ALEPH_SCHEDULER_URL` | optional overrides |

The proxy serves the commit and image hash at `/api/tee/attestation` so visitors can rebuild the
image, and exits with a message when they are missing in production or are not 40 and 64 hex
characters. `CORS_ORIGINS` lists the origins the proxy answers preflights for and adds
`Access-Control-Allow-Origin` for, on its own responses and on enclave responses that carry none.
Its keep-alive timeout (95 s) is above Traefik's 90 s idle timeout.

The web image takes `VITE_BETA_DEPLOYER` (`ALEPH_CREDITS_OWNER`) and `VITE_BETA_VPROGRAM_HASH` (the
item hash) as build args; the browser verifier fails as "not pinned" in a production build without
them, so rebuild the web image after each deploy.

The CRN `685ad7a7c344` is pinned because its SEV-SNP firmware (TCB) meets the verifier's floor.
The guest needs some seconds after `ready` before its first call succeeds.

## Funding

> **Any restart, reboot or credit exhaustion of the V-PROGRAM creates a new key: every fund on the
> old address (HBAR, USDC, ETH) is lost forever. Nobody, the operator included, can recover it.
> Send only what you accept to lose.**

At boot the enclave creates its own key, checks that the main server's configuration, database
and code load (status `failed` with the reason otherwise), obtains its SNP report (status `failed`,
`no attestation: ...`, retried until it exists), and only then logs `<address> awaiting funding`;
`GET /api/tee` on the attested endpoint returns the same address, with the SNP report binding it.

- **Hedera:** send 10 HBAR to that EVM address. The transfer auto-creates the account through its
  EVM alias; the enclave then associates USDC and continues its boot. Setup costs about 2.55 HBAR
  (USDC association 1.14, the two HCS topics 0.68 each); the rest pays HCS messages and staking
  changes.
- **Base USDC:** send USDC on Base to the same address. It buys the V-PROGRAM's compute credits
  (≈$0.0285/h ≈ $0.68/day per 1 vCPU / 2 GiB; the size `deploy.sh` requests scales it, and credit
  exhaustion stops the VM and loses the key; $1 always stays on Base) and
  pays the reasoning escalation: the free first pass escalates to `AGENT_ESCALATION_MODEL`
  (`beta.env`), paid per call from this same USDC.
- **Base ETH:** send about $0.20 of ETH on Base for Aave and ETH-swap gas. Below $0.10 of ETH the
  enclave then buys ETH itself with its USDC.

## Teardown

```sh
aleph vprogram delete <item hash>
```

This sends a FORGET; the scheduler then stops the VM. The DB lives on a tmpfs, so all state in
the guest is lost.

## What is measured

`aleph vprogram create` dm-verity-formats the image and computes the SEV-SNP launch measurement
from the runtime bundle and the workload. The measurement therefore covers the runtime
(firmware, kernel, initrd) and the exact bytes of this image: Rhizo's code, Node, the
native addon, `init.sh`, `beta.env`, `resolv.conf` and the CA bundle. It does not cover anything
created at runtime: the enclave's key, the SQLite DB in `/tmp`, or responses from external
services. The image is read-only in the guest; writable scratch is tmpfs.

The books' HCS topics (ledger and decisions) are created by the enclave at boot with the enclave's
key as submit key and no admin key: they are immutable. Nobody, the enclave included, can update
or delete them, and only the enclave key can submit messages to them.

## Verify it yourself

On an x86_64 Linux host with Nix and `veritysetup` (cryptsetup):

```sh
git checkout <commit>                      # printed by deploy.sh, served at /api/tee/attestation
nix build ./tee#workload && sha256sum result   # must equal the image sha256
MSG=https://api2.aleph.im/api/v0/messages/<item hash>
curl -s $MSG | jq .message.content.workload    # ref, hash_tree (STORE messages), roothash
# the STORE messages' content.item_hash are the files: download both
curl -o image.ext4 https://api2.aleph.im/api/v0/storage/raw/<workload file hash>
curl -o hash_tree  https://api2.aleph.im/api/v0/storage/raw/<hash_tree file hash>
cmp image.ext4 result                          # the stored image is your build
veritysetup verify image.ext4 hash_tree <roothash>
```

Then check the live enclave's SNP report (`aleph vprogram call <item hash> /api/tee --verbose`, or
the browser check on the beta page): AMD signature chain, firmware floor, debug off, `report_data`
binding the agent's address, and a launch measurement that is one of the message's
`verification.measurements`.

Limit: the launch measurement is a function of the runtime (firmware, kernel, initrd, cmdline)
and the roothash, computed by `aleph vprogram create`. The steps above tie the roothash to your
build, but nothing here recomputes the measurement from the runtime: that link still trusts the
measurements published in Aleph's V-PROGRAM message and the runtime bundle it references.
