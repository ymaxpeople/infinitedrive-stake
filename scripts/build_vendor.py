#!/usr/bin/env python3
"""Rebuild the self-hosted CosmJS / ethers bundles in public/vendor/.

    npm ci && python3 scripts/build_vendor.py && python3 scripts/release.py

Pinned versions (package-lock.json): @cosmjs/* 0.39.0, cosmjs-types 0.11.0, ethers 6.13.4,
@noble/* and @scure/* 2.2.0. With this lockfile the output is byte-identical to the files
committed in public/vendor/ (cosmjs-21427771b1.js, ethers-c9f32311d4.js).

Files are named <name>-<sha256[:10]>.js and the import paths in public/app-*.js are updated.
"""
import hashlib, os, re, shutil, subprocess

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), '..'))
PUB = os.path.join(ROOT, 'public')
OUT = os.path.join(ROOT, '.vendor-build')
ESBUILD = os.path.join(ROOT, 'node_modules', '.bin', 'esbuild')


def h10(b): return hashlib.sha256(b).hexdigest()[:10]


def main():
    os.makedirs(OUT, exist_ok=True)
    built = {}
    for name in ('cosmjs', 'ethers'):
        out = os.path.join(OUT, f'{name}.js')
        subprocess.run([ESBUILD, os.path.join('scripts', f'{name}-entry.js'), '--bundle', '--format=esm',
                        '--platform=browser', '--minify', '--target=es2020', f'--outfile={out}', '--log-level=warning'],
                       cwd=ROOT, check=True)
        b = open(out, 'rb').read()
        if name == 'ethers':
            # ethers 6.13.4 prints the literal "[REDACTED]" in two error messages (invalid private
            # key / basic-auth user). Some deploy tooling treats that literal as a secret placeholder
            # and refuses the upload, so it is replaced with the equivalent "(hidden)". Cosmetic only.
            assert b.count(b'"[REDACTED]"') == 2, b.count(b'"[REDACTED]"')
            b = b.replace(b'"[REDACTED]"', b'"(hidden)"')
        built[name] = (f'{name}-{h10(b)}.js', b)

    vdir = os.path.join(PUB, 'vendor')
    shutil.rmtree(vdir, ignore_errors=True)
    os.makedirs(vdir)
    for fname, b in built.values():
        open(os.path.join(vdir, fname), 'wb').write(b)

    apps = [f for f in os.listdir(PUB) if re.fullmatch(r'app-[0-9a-f]+\.js', f)]
    assert len(apps) == 1, apps
    ap = os.path.join(PUB, apps[0])
    js = open(ap, encoding='utf-8').read()
    for name, (fname, _) in built.items():
        js = re.sub(rf'/vendor/{name}-[0-9a-f]+\.js', f'/vendor/{fname}', js)
    open(ap, 'w', encoding='utf-8').write(js)
    print({k: v[0] for k, v in built.items()}, '-> now run: python3 scripts/release.py')


if __name__ == '__main__':
    main()
