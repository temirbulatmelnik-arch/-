import argparse
import http.server
import json
import mimetypes
import os
import re
import tempfile
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from playwright.sync_api import expect, sync_playwright

parser = argparse.ArgumentParser(description='Exercise an installed Kurs PWA upgrade on an isolated localhost origin')
parser.add_argument('--old-dist', required=True, type=Path, help='Production dist of the installed version')
parser.add_argument('--new-dist', required=True, type=Path, help='Production dist of the update candidate')
parser.add_argument('--engine', choices=('chromium', 'webkit'), default='chromium')
parser.add_argument('--legacy-conflict', action='store_true', help='Exercise a late write by the old build in a separate run')
args = parser.parse_args()
base = args.old_dist.resolve()
candidate = args.new_dist.resolve()
engine = args.engine
legacy_conflict = args.legacy_conflict
for root in (base, candidate):
    if not all((root / name).is_file() for name in ('index.html', 'sw.js')):
        parser.error(f'Expected a production PWA build with index.html and sw.js: {root}')
workspace = tempfile.TemporaryDirectory(prefix=f'kurs-pwa-upgrade-{engine}-')
artifacts = Path(workspace.name)

fixture = {'version': 10, 'state': {
    'ready': True, 'asOf': '2027-01-11', 'templateFrom': '2027-01',
    'cardBalance': {'amount': 1723.48, 'date': '2027-01-10', 'at': '2027-01-10T13:00:00Z', 'kind': 'available', 'source': 'manual', 'operationIds': ['expense:training-open-ride'], 'includedExpenseIds': ['training-open-ride']},
    'reserve': 3407.56, 'reserveLog': [{'id': 'training-reserve', 'date': '2027-01-10', 'at': '2027-01-10T13:00:00Z', 'amount': 3407.56, 'note': 'Учебная сверка', 'abs': True}],
    'expenses': [{'id': 'training-open-ride', 'date': '2027-01-10', 'amount': 58, 'category': 'transport', 'source': 'life', 'origin': 'manual', 'createdAt': '2027-01-10T12:00:00Z'}],
    'oneOff': [{'key': 'training:charge', 'kind': 'payment', 'title': 'Учебный платёж', 'date': '2027-01-10', 'dateMode': 'exact', 'amount': 46}],
    'marks': {'training:charge': {'done': True, 'amount': 46, 'paidDate': '2027-01-10', 'paidFrom': 'reserve'}},
    'weeklyOverrides': [{'from': '2027-01-11', 'to': '2027-01-17', 'amount': 2300}],
    'settings': {'tourSeen': 100, 'theme': 'dark'},
    'accountBook': {'operations': [], 'accounts': [], 'paymentAccounts': {}, 'splitPlans': [], 'splitDebits': [], 'paymentRouting': 'life'},
}}


def main_module(root):
    return re.search(r'type="module"[^>]*src="(\./[^\"]+)"', (root/'index.html').read_text()).group(1)


old_module, new_module = main_module(base), main_module(candidate)
assert old_module != new_module, 'Expected two physically different builds'
version = {'root': base, 'fail': None, 'misses': []}


class Server(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        path = urlsplit(self.path).path
        if path == '/probe.html':
            self.send_response(200)
            self.send_header('Content-Type', 'text/html')
            self.end_headers()
            self.wfile.write(b'<!doctype html><title>Local worker probe</title>')
            return
        if '..' in Path(path).parts or not path.startswith(('/kurs/', '/old/')):
            self.send_error(404)
            return
        is_old = path.startswith('/old/')
        root = base if is_old else version['root']
        name = path.removeprefix('/old/' if is_old else '/kurs/') or 'index.html'
        if not is_old and name == version['fail']:
            version['misses'].append(name)
            self.send_error(503)
            return
        file = root / name
        if not file.is_file():
            self.send_error(404)
            return
        data = file.read_bytes()
        self.send_response(200)
        self.send_header('Content-Type', mimetypes.guess_type(file.name)[0] or 'application/octet-stream')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        try:
            self.wfile.write(data)
        except BrokenPipeError:
            pass

    def log_message(self, *args):
        pass


server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Server)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
url = f'http://127.0.0.1:{server.server_address[1]}/kurs/'
confirmed = {'expenses', 'debts', 'oneOff', 'marks', 'weeklyOverrides', 'reserveLog', 'reserve', 'cardBalance', 'checkups', 'closures', 'work'}


def file_at(page, filename):
    data = page.get_by_role('heading', name='Данные', exact=True).locator('..')
    with page.expect_download() as download:
        data.get_by_role('button', name='Сохранить', exact=True).evaluate('button => button.click()')
    path = artifacts / filename
    download.value.save_as(path)
    expect(page.get_by_text('Сохраните файл в «Файлы» или iCloud Drive', exact=True)).to_be_visible()
    raw = json.loads(path.read_text())
    assert raw['app'] == 'kurs', 'Expected a native backup, not an exchange file'
    return raw, path


def open_settings(page):
    # WPE suppresses the physical click while a sibling page owns the viewport.
    page.get_by_role('button', name='Настройки', exact=True).evaluate('button => button.click()')
    expect(page.get_by_role('heading', name='Данные', exact=True).locator('..')).to_be_visible()


def close_settings(page):
    quiz = page.get_by_role('dialog', name='Настройки')
    quiz.get_by_role('button', name='Закрыть', exact=True).evaluate('button => button.click()')
    expect(quiz).to_have_count(0)


def snapshot_assert(state, expected):
    for key in confirmed:
        assert state.get(key) == expected.get(key), f'Original field changed during migration: {key}'
    assert state['accountBook']['operations'] == expected['accountBook']['operations'], 'Canonical facts changed during migration'
    assert len({x['id'] for x in state['expenses']}) == len(state['expenses'])


def purchase(page, amount):
    page.bring_to_front()
    page.get_by_role('button', name=re.compile('^Записать трату')).evaluate('button => button.click()')
    dialog = page.get_by_role('dialog', name='Новая операция')
    expect(dialog).to_be_visible()
    keyboard = dialog.get_by_role('group', name='Клавиатура суммы')
    for digit in str(amount):
        keyboard.get_by_role('button', name=digit, exact=True).evaluate('button => button.click()')
    dialog.get_by_role('button', name='Продукты', exact=True).evaluate('button => button.click()')
    expect(dialog.get_by_role('textbox', name='Сумма')).to_have_value(str(amount))
    dialog.get_by_role('button', name=re.compile('^Записать ')).evaluate('button => button.click()')
    expect(page.get_by_text(re.compile('^Записано'))).to_be_visible()


def read_old_keys(page):
    return page.evaluate('keys => keys.map(key => localStorage.getItem(key))',
                         ['kurs', 'kurs:journal-v11', 'kurs:journal-v10', 'kurs:before-1.0'])


def current_assets(page):
    return page.locator('script[type=module][src]').first.get_attribute('src')


def new_page(ctx):
    blank = next((p for p in ctx.pages if p.url == 'about:blank'), None)
    page = blank or ctx.new_page()
    page.clock.set_fixed_time(datetime(2027, 1, 11, 12, tzinfo=timezone.utc))
    page.set_default_timeout(10000)
    page.on('pageerror', lambda message: print('BROWSER ERROR:', message, flush=True))
    return page


def wait_worker(page):
    page.evaluate('navigator.serviceWorker.ready.then(() => true)')
    try:
        page.wait_for_function('navigator.serviceWorker.controller?.state === "activated"', timeout=2500)
    except Exception:
        page.reload(wait_until='domcontentloaded')
        page.wait_for_function('navigator.serviceWorker.controller?.state === "activated"', timeout=12000)


def check_update(page):
    return page.evaluate("""async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      window.kursPreviousWorker = navigator.serviceWorker.controller;
      window.kursUpdateState = '';
      const onState = () => {
        const worker = reg.installing ?? reg.waiting;
        if (!worker) return;
        const read = () => { window.kursUpdateState = worker.state; };
        read(); worker.addEventListener('statechange', read);
      };
      reg.addEventListener('updatefound', onState, {once: true});
      try { await reg.update(); } catch (e) { return String(e); }
      onState();
      return null;
    }""")


with sync_playwright() as pw:
    kind = getattr(pw, engine)
    executable = os.environ.get('KURS_CHROMIUM_EXECUTABLE')
    launch = {'executable_path': executable} if engine == 'chromium' and executable else {}
    device = {k: v for k, v in pw.devices["iPhone 13"].items() if k != "default_browser_type"}
    profile = (artifacts/'profile').as_posix()
    ctx = kind.launch_persistent_context(profile, **device, **launch, timezone_id='Europe/Moscow', accept_downloads=True, reduced_motion='reduce')
    try:
        ctx.add_init_script('if (location.pathname.startsWith("/kurs/") && !localStorage.getItem("kurs")) localStorage.setItem("kurs", ' + json.dumps(json.dumps(fixture)) + ');')
        page = new_page(ctx)
        page.goto(url, wait_until='domcontentloaded')
        wait_worker(page)
        expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
        assert current_assets(page) == old_module
        purchase(page, 41)
        open_settings(page)
        before, before_path = file_at(page, 'training-before.json')
        assert [row['amount'] for row in before['expenses']] == [58, 41]
        close_settings(page)
        expected_source = read_old_keys(page)
        assert expected_source[0] and expected_source[1], 'Old build did not persist its source and active journal'

        version.update(root=candidate, fail=new_module.removeprefix('./'))
        check_update(page)
        for i in range(100):
            if version['misses']:
                break
            time.sleep(.05)
        assert version['misses'], 'Workbox did not request the injected missing asset'
        page.wait_for_function('window.kursUpdateState === "redundant"', timeout=12000)
        assert page.evaluate('navigator.serviceWorker.controller === window.kursPreviousWorker')
        page.reload(wait_until='domcontentloaded')
        expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
        assert current_assets(page) == old_module
        wait_worker(page)
        assert read_old_keys(page) == expected_source
        print(f'{engine}: interrupted Workbox installation retains old controlled shell and original profile', flush=True)

        page.bring_to_front()
        standby = new_page(ctx)
        standby.goto(url, wait_until='domcontentloaded')
        wait_worker(standby)
        assert current_assets(standby) == old_module
        expect(standby.get_by_role('navigation', name='Разделы')).to_be_visible()
        version['fail'] = None
        page.bring_to_front()
        check_update(page)
        deadline = time.monotonic() + 25
        reached = False
        waiting = False
        status = None
        while time.monotonic() < deadline:
            status = page.evaluate('''async asset => {
                const reg = await navigator.serviceWorker.getRegistration();
                const cached = !!await caches.match(new URL(asset, location.href));
                return {waiting:reg?.waiting?.state, installing:reg?.installing?.state, seen:window.kursUpdateState,
                        different: navigator.serviceWorker.controller !== window.kursPreviousWorker, cached};
            }''', new_module)
            waiting = status.get('waiting') == 'installed'
            if (waiting or status.get('different') or status.get('seen') == 'activated') and status.get('cached'):
                reached = True
                break
            if not status.get('installing') and not waiting and not status.get('cached'):
                page.evaluate('navigator.serviceWorker.getRegistration().then(reg => reg.update()).catch(() => {})')
            time.sleep(.4)
        assert reached, ("Worker did not install and cache the candidate", status)
        assert waiting, 'Candidate worker must wait while old clients are open'
        assert current_assets(standby) == old_module
        standby.bring_to_front()
        open_settings(standby)
        close_settings(standby)
        assert standby.evaluate('navigator.serviceWorker.getRegistration().then(reg => !!reg?.waiting)')
        print(f'{engine}: the second old controlled window opened lazy Settings while the candidate SW was waiting', flush=True)

        parking = ctx.new_page()
        parking.goto(url.replace('/kurs/', '/probe.html'), wait_until='domcontentloaded')
        assert parking.evaluate('navigator.serviceWorker.controller === null')
        for old in ctx.pages:
            if old != parking:
                old.close()
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            status = parking.evaluate('''async () => {
                const reg = await navigator.serviceWorker.getRegistration('/kurs/');
                return [reg?.waiting?.state, reg?.active?.state];
            }''')
            if status == [None, 'activated']:
                break
            time.sleep(.2)
        else:
            raise AssertionError(f'Candidate did not activate after all controlled tabs closed: {status}')
        page = new_page(ctx)
        page.goto(url, wait_until='domcontentloaded')
        assert current_assets(page) == new_module, (current_assets(page), new_module)
        wait_worker(page)
        expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
        assert read_old_keys(page) == expected_source
        open_settings(page)
        migrated, _ = file_at(page, 'training-migrated.json')
        snapshot_assert(migrated, before)
        close_settings(page)
        print(f'{engine}: update activated (waited for all old clients={waiting}); full native financial history and source bytes match', flush=True)

        if legacy_conflict:
            purchase(page, 73)
            old_late = new_page(ctx)
            old_late.goto(url.replace('/kurs/', '/old/'), wait_until='domcontentloaded')
            expect(old_late.get_by_role('navigation', name='Разделы')).to_be_visible()
            assert current_assets(old_late) == old_module
            purchase(old_late, 29)
            expect(page.get_by_text(re.compile('код проверки legacy-conflict'))).to_be_visible()
            page.bring_to_front()

            def download_recovery(name):
                page.get_by_role('button', name=name, exact=True).click()
                with page.expect_download() as download:
                    page.get_by_role('link', name='Скачать файл копии', exact=True).click()
                payload = json.loads(download.value.path().read_text())
                assert payload['app'] == 'kurs'
                return payload

            recent = download_recovery('Сохранить копию')
            delayed = download_recovery('Сохранить данные старой версии')
            expected = [row['amount'] for row in before['expenses']]
            assert [row['amount'] for row in recent['expenses']] == [*expected, 73]
            assert [row['amount'] for row in delayed['expenses']] == [*expected, 29]
            assert recent['expenses'][:-1] == delayed['expenses'][:-1] == before['expenses']
            expect(page.get_by_text(re.compile('код проверки legacy-conflict'))).to_be_visible()
            page.reload(wait_until='domcontentloaded')
            expect(page.get_by_text(re.compile('код проверки legacy-conflict'))).to_be_visible()
            print(f'{engine}: actual old writer after IDB migration triggers legacy-conflict; both separate native copies retain their transaction IDs after reload', flush=True)
            raise SystemExit(0)

        server.shutdown()
        server.server_close()
        ctx.close()
        ctx = kind.launch_persistent_context(profile, **device, **launch, timezone_id='Europe/Moscow', accept_downloads=True, reduced_motion='reduce')
        page = new_page(ctx)
        page.goto(url, wait_until='domcontentloaded')
        expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
        assert current_assets(page) == new_module, (current_assets(page), new_module)
        wait_worker(page)
        purchase(page, 73)
        page.reload(wait_until='domcontentloaded')
        expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
        open_settings(page)
        after_write, _ = file_at(page, 'training-offline.json')
        assert [row['amount'] for row in after_write['expenses']] == [*(row['amount'] for row in before['expenses']), 73]
        assert after_write['expenses'][:-1] == before['expenses']
        print(f'{engine}: cold browser restart and new transaction offline with HTTP server stopped; new and old facts persisted', flush=True)

        page.get_by_role('heading', name='Данные', exact=True).locator('..').locator('input[type=file]').set_input_files(before_path)
        page.get_by_role('heading', name='Данные', exact=True).locator('..').get_by_role('button', name='Восстановить из файла', exact=True).evaluate('button => button.click()')
        expect(page.get_by_text('Копия восстановлена', exact=True)).to_be_visible()
        rolled_back, _ = file_at(page, 'training-rollback.json')
        snapshot_assert(rolled_back, before)
        page.get_by_role('heading', name='Данные', exact=True).locator('..').get_by_role('button', name='Отменить последнее восстановление', exact=True).evaluate('button => button.click()')
        expect(page.get_by_text('Восстановление отменено', exact=True)).to_be_visible()
        restored, _ = file_at(page, 'training-undo.json')
        snapshot_assert(restored, after_write)
        print(f'{engine}: native restore and undo restore completed offline; same facts and stable IDs', flush=True)
    finally:
        ctx.close()
        if thread.is_alive():
            server.shutdown()
            server.server_close()
