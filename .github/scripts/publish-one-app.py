"""Install one reviewed app artifact in an existing, clean gh-pages checkout."""
import argparse
import hashlib
import re
import stat
import subprocess
from pathlib import Path, PurePosixPath
from zipfile import ZipFile

ROOT_FILES = frozenset('index.html install.html manifest.webmanifest sw.js favicon.ico favicon.svg apple-touch-icon-180x180.png maskable-icon-512x512.png pwa-64x64.png pwa-192x192.png pwa-512x512.png tonus.mobileconfig'.split())
PRIVATE_KURS = frozenset({'seed.enc.json', 'inbox.enc.json'})
HASHED = re.compile(r'^assets/[^/]+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$')
SHA = re.compile(r'^[0-9a-f]{40}$')


def owns(app, file):
    if app != 'tonus':
        return file.startswith(app + '/')
    return (file in ROOT_FILES or file.startswith(('assets/', 'figure/'))
            or re.fullmatch(r'workbox-[a-f0-9]+\.js', file) is not None)


def destination(app, file):
    return file if app == 'tonus' else f'{app}/{file}'


def git(site, *args):
    return subprocess.check_output(['git', '-C', str(site), *args])


def require_clean(site):
    if git(site, 'status', '--porcelain', '-z'):
        raise ValueError('Pages checkout must be clean')


def remap_private(site, entries):
    sw = entries['sw.js'].decode()
    for name in sorted(PRIVATE_KURS):
        if name in entries:
            raise ValueError('Kurs artifact must omit personal payloads')
        target = site / 'kurs' / name
        if not target.is_file() or target.is_symlink():
            raise ValueError(f'Existing Pages payload missing: {name}')
        entries[name] = target.read_bytes()
        pattern = r'(url:"' + re.escape(name) + r'",revision:")[0-9a-f]+'
        revision = hashlib.md5(entries[name], usedforsecurity=False).hexdigest()
        sw, count = re.subn(pattern, lambda m: m[1] + revision, sw)
        if count != 1:
            raise ValueError(f'Expected exactly one placeholder revision for {name}')
    entries['sw.js'] = sw.encode()


def publish(site, app, artifact):
    with ZipFile(artifact) as package:
        entries = {}
        for record in package.infolist():
            file = record.filename
            relative = PurePosixPath(file)
            if (not relative.parts or relative.is_absolute() or '..' in relative.parts or
                    '\\' in file or any(part.startswith('.') for part in relative.parts) or
                    relative.as_posix() != file.rstrip('/') or stat.S_ISLNK(record.external_attr >> 16)):
                raise ValueError(f'Unsafe archive path: {file}')
            if app == 'tonus' and (not record.is_dir() or file.rstrip('/') not in {'assets', 'figure'}):
                if not owns(app, file):
                    raise ValueError(f'File outside Tonus ownership: {file}')
            if record.is_dir():
                continue
            if file in entries:
                raise ValueError(f'Duplicate archive path: {file}')
            entries[file] = package.read(record)
    if not {'index.html', 'sw.js', 'manifest.webmanifest'} <= entries.keys():
        raise ValueError('Artifact is missing the PWA entry points')
    if app == 'kurs':
        remap_private(site, entries)
    if app == 'tonus':
        sw = entries['sw.js']
        routes = re.search(rb'denylist:\[([^\]]+)\]', sw)
        required = (rb'/\/linia\//', rb'/\/kurs\//')
        if not routes or any(pattern not in routes[1] for pattern in required):
            raise ValueError('Tonus navigation fallback must exclude both nested PWAs')
    for file, contents in entries.items():
        relative = destination(app, file)
        target = site / relative
        if not owns(app, relative) or any(candidate.is_symlink() for candidate in (target, *target.parents)):
            raise ValueError(f'Unsafe destination: {relative}')
        if HASHED.fullmatch(file) and target.exists() and target.read_bytes() != contents:
            raise ValueError(f'Conflicting immutable asset: {relative}')
    for file, contents in entries.items():
        target = site / destination(app, file)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(contents)


def rollback(site, app, release):
    if not SHA.fullmatch(release):
        raise ValueError('Rollback requires a full Pages commit SHA')
    git(site, 'merge-base', '--is-ancestor', release, 'HEAD')
    if f'Pages-App: {app}' not in git(site, 'show', '-s', '--format=%B', release).decode().splitlines():
        raise ValueError('Commit was not made by this publisher for the selected app')
    if len(git(site, 'rev-list', '--parents', '-1', release).decode().split()) != 2:
        raise ValueError('Expected a regular single-parent release')
    changes = git(site, 'diff', '--name-only', '-z', release + '^', release).decode().rstrip('\0').split('\0')
    later = git(site, 'log', '--format=%H', '--name-only', '-z', release + '..HEAD').decode().split('\0')
    if any(owns(app, file.strip()) for file in later if file.strip()):
        raise ValueError('A later change to this app exists')
    if not changes or any(not file or not owns(app, file) for file in changes):
        raise ValueError('Rollback crosses app boundary')
    for file in changes:
        prior = subprocess.run(['git', '-C', str(site), 'show', f'{release}^:{file}'], capture_output=True)
        target = site / file
        app_path = file if app == 'tonus' else file.removeprefix(app + '/')
        if prior.returncode == 0:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(prior.stdout)
        elif not HASHED.fullmatch(app_path):
            target.unlink(missing_ok=True)


def finish(site, app):
    subprocess.run(['git', '-C', str(site), 'add', '-A'], check=True)
    names = git(site, 'diff', '--cached', '--name-only', '-z').decode().split('\0')
    if any(not owns(app, file) for file in names if file):
        raise ValueError('Staged changes would affect another app')


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('site', type=Path)
    parser.add_argument('app', choices=('tonus', 'linia', 'kurs'))
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument('--artifact', type=Path)
    mode.add_argument('--rollback')
    args = parser.parse_args()
    require_clean(args.site)
    if args.artifact:
        publish(args.site, args.app, args.artifact)
    else:
        rollback(args.site, args.app, args.rollback)
    finish(args.site, args.app)
