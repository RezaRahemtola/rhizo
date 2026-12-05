{
  description = "Rhizo enclave workload: ext4 root filesystem for the Aleph aleph.exec/1 runtime";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      lib = pkgs.lib;

      nodejs = pkgs.nodejs_26;
      pnpm = pkgs.pnpm_12;

      # Only these files reach the build, so the measurement depends on nothing else in the repo.
      # web/package.json is required for pnpm to accept the workspace lockfile.
      src = lib.fileset.toSource {
        root = ./..;
        fileset = lib.fileset.unions [
          ../package.json
          ../pnpm-lock.yaml
          ../pnpm-workspace.yaml
          ../web/package.json
          ../scripts/build.mjs
          ../src
        ];
      };

      # Shared libraries better_sqlite3.node links against. The image carries rhizo's files but
      # not its store path, so these must be listed as store paths of the image.
      rhizoRuntimeLibs = [
        pkgs.stdenv.cc.cc.lib
        pkgs.stdenv.cc.libc
      ];

      rhizo = pkgs.stdenv.mkDerivation (finalAttrs: {
        pname = "rhizo";
        version = "0.1.0";
        inherit src;

        pnpmWorkspaces = [ "rhizo" ];
        pnpmDeps = pkgs.fetchPnpmDeps {
          inherit (finalAttrs) pname version src pnpmWorkspaces;
          inherit pnpm;
          fetcherVersion = 5;
          # Regenerate after any change to pnpm-lock.yaml: set to "" and copy the hash nix reports.
          hash = "sha256-at2XHYmmHLAJs9C56bDioX9vCwZjELmBB45bw1isYdM=";
        };

        nativeBuildInputs = [
          nodejs
          pnpm
          pkgs.pnpmConfigHook
          pkgs.node-gyp
          pkgs.python3
        ];

        buildPhase = ''
          runHook preBuild
          node scripts/build.mjs
          # pnpm installs with --ignore-scripts; the addon is compiled here against this nodejs.
          pushd "$(readlink -f node_modules/better-sqlite3)"
          npm_config_nodedir=${nodejs} node-gyp rebuild --release --force_build=1
          popd
          runHook postBuild
        '';

        # Fails the build if the output gains a reference the image would not carry.
        allowedReferences = rhizoRuntimeLibs;

        # dist bundles every dependency except better-sqlite3, which has no runtime dependencies.
        installPhase = ''
          runHook preInstall
          mkdir -p $out/node_modules/better-sqlite3/build/Release
          cp -r dist $out/dist
          bs=$(readlink -f node_modules/better-sqlite3)
          cp -r $bs/package.json $bs/lib $out/node_modules/better-sqlite3/
          cp $bs/build/Release/better_sqlite3.node $out/node_modules/better-sqlite3/build/Release/
          runHook postInstall
        '';
      });

      rootEnv = pkgs.buildEnv {
        name = "rhizo-rootfs-env";
        paths = [
          pkgs.bash
          pkgs.coreutils
          pkgs.util-linux
          pkgs.nftables
          pkgs.snpguest
          pkgs.cacert
          nodejs
        ];
      };

      ext4 = pkgs.callPackage "${nixpkgs}/nixos/lib/make-ext4-fs.nix" {
        storePaths = [ rootEnv ] ++ rhizoRuntimeLibs;
        volumeLabel = "rhizo";
        populateImageCommands = ''
          mkdir -p ./files/{sbin,etc,app,usr,proc,sys,dev,tmp,run}
          ln -s ${rootEnv}/bin ./files/bin
          ln -s ${rootEnv}/bin ./files/usr/bin
          install -m 0755 ${./init.sh} ./files/sbin/init
          install -m 0644 ${./beta.env} ./files/app/beta.env
          # Real files, not symlinks: dist/tee.js runs only when import.meta.url equals argv[1],
          # and node resolves symlinks in import.meta.url.
          cp -r ${rhizo}/dist ${rhizo}/node_modules ./files/app/
          # nixpkgs nodejs trusts the OpenSSL default store (/etc/ssl), not its bundled CA list.
          mkdir -p ./files/etc/ssl/certs
          ln -s ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt ./files/etc/ssl/certs/ca-certificates.crt
          ln -s ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt ./files/etc/ssl/cert.pem
          printf 'nameserver 8.8.8.8\nnameserver 8.8.4.4\n' > ./files/etc/resolv.conf
          printf '127.0.0.1 localhost\n::1 localhost\n' > ./files/etc/hosts
          printf 'root:x:0:0:root:/tmp:/bin/sh\n' > ./files/etc/passwd
          printf 'root:x:0:\n' > ./files/etc/group
          chmod 1777 ./files/tmp
        '';
      };

      # mkfs.ext4 draws a random directory hash seed unless one is given; pinning it makes the
      # image, and so the measurement, a pure function of the inputs.
      mkfsCall = "fakeroot mkfs.ext4 -L";
      workload =
        assert lib.hasInfix mkfsCall ext4.buildCommand;
        ext4.overrideAttrs (old: {
          buildCommand =
            builtins.replaceStrings [ mkfsCall ]
              [ "fakeroot mkfs.ext4 -E hash_seed=44444444-4444-4444-8888-888888888888 -L" ]
              old.buildCommand;
        });
    in
    {
      packages.${system} = {
        inherit rhizo workload;
        # Used by deploy.sh to read the CLI's JSON output.
        inherit (pkgs) jq;
        default = workload;
      };
    };
}
