#!/usr/bin/env python3
"""R36 integration via actual forms, 2.9 exchange and two renderer threads.

Run after npm run build. Uses a temporary localhost origin and synthetic data only.
Python dependencies: playwright and a compatible Chromium or WebKit installation.
KURS_TEST_ENGINE=webkit selects WebKit. --dist can select an alternate build.
--legacy-race forces a synchronized compare/write gap in the old localStorage build.
"""

import argparse
import asyncio
from base64 import b64decode
from collections import Counter
from contextlib import contextmanager
from decimal import Decimal
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import signal
from threading import Barrier, BrokenBarrierError, Event, Lock, Thread
from urllib.parse import urlsplit

from playwright.async_api import async_playwright, expect


DAY = '2027-02-08'
START_CARD = 1543210
START_RESERVE = 567890
WEEK_LIMIT = 1700100
FIXTURE = {'version': 9, 'state': {
    'ready': True,
    'asOf': DAY,
    'templateFrom': '2027-02',
    'settings': {'tourSeen': 100},
    'reserve': START_RESERVE / 100,
    'reserveLog': [{'id': 'test-reserve', 'date': '2027-02-07', 'at': '2027-02-07T15:00:00Z',
                    'amount': START_RESERVE / 100, 'note': 'Сверка', 'abs': True}],
    'cardBalance': {'amount': START_CARD / 100, 'date': '2027-02-07',
                    'at': '2027-02-07T15:00:00Z', 'source': 'manual'},
    'weeklyOverrides': [{'from': DAY, 'to': '2027-02-14', 'amount': WEEK_LIMIT / 100}],
}}


@contextmanager
def test_server(directory):
    barriers = {}
    lock = Lock()
    paused_write = Event()
    release_write = Event()

    class Handler(SimpleHTTPRequestHandler):
        def log_message(self, _format, *args):
            pass

        def do_GET(self):
            path = urlsplit(self.path).path
            if not path.startswith('/_kurs_r36/'):
                return super().do_GET()
            if path == '/_kurs_r36/paused-write':
                paused_write.set()
                if not release_write.wait(timeout=12):
                    self.send_error(408, 'The transaction test did not finish')
                    return
            else:
                with lock:
                    barrier = barriers.setdefault(path, Barrier(2, timeout=12))
                try:
                    barrier.wait()
                except BrokenBarrierError:
                    self.send_error(408, 'Both test renderers did not reach the barrier')
                    return
            self.send_response(204)
            self.send_header('Cache-Control', 'no-store')
            self.end_headers()

    with ThreadingHTTPServer(('127.0.0.1', 0), partial(Handler, directory=directory)) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}/', paused_write, release_write
        finally:
            release_write.set()
            server.shutdown()
            thread.join()


async def open_page(context, origin, preserve_stale_view=False):
    page = await context.new_page()
    if preserve_stale_view:
        await page.add_init_script('''
          const Channel = window.BroadcastChannel;
          if (Channel) window.BroadcastChannel = class extends Channel {
            constructor(name) {
              super(name);
              if (name === 'kurs-finance-journal') this.addEventListener('message', event => event.stopImmediatePropagation());
            }
          };
          window.addEventListener('storage', event => event.stopImmediatePropagation(), true);
          document.addEventListener('visibilitychange', event => event.stopImmediatePropagation(), true);
        ''')
    page.set_default_timeout(12000)
    await page.goto(origin, wait_until='domcontentloaded')
    await expect(page.get_by_role('navigation', name='Разделы')).to_be_visible()
    return page


async def check_independent_execution(context, pages, engine):
    if engine == 'chromium':
        sessions = await asyncio.gather(*(context.new_cdp_session(page) for page in pages))
        ids = await asyncio.gather(*(cdp.send('Runtime.getIsolateId') for cdp in sessions))
        assert ids[0] != ids[1], 'Both documents unexpectedly use the same renderer isolate'
        await asyncio.gather(*(cdp.detach() for cdp in sessions))
    intervals = await asyncio.gather(*(page.evaluate('''async participant => {
      const response = await fetch('/_kurs_r36/parallel-execution?' + participant, {cache: 'no-store'});
      if (!response.ok) throw Error('Renderer probe did not start together');
      const clock = () => performance.timeOrigin + performance.now();
      const start = clock();
      while (clock() < start + 500) { /* two page-main JS tasks must overlap */ }
      return [start, clock()];
    }''', participant) for participant, page in enumerate(pages)))
    overlap = min(interval[1] for interval in intervals) - max(interval[0] for interval in intervals)
    assert overlap > 150, f'Independent renderer execution was not demonstrated ({overlap:.0f} ms)'
    print(f'{engine}: independent renderer tasks overlapped by {overlap:.0f} ms', flush=True)


async def expense_form(page, amount):
    await page.get_by_role('button', name=re.compile('^Записать трату')).evaluate('button => button.click()')
    dialog = page.get_by_role('dialog', name='Новая операция')
    value = dialog.get_by_role('textbox', name='Сумма', exact=True)
    await expect(value).to_have_value('')
    keyboard = dialog.get_by_role('group', name='Клавиатура суммы')
    for digit in str(amount):
        await keyboard.get_by_role('button', name=digit, exact=True).evaluate('button => button.click()')
    await expect(value).to_have_value(str(amount))
    await dialog.get_by_role('button', name='Продукты', exact=True).evaluate('button => button.click()')
    return dialog, dialog.get_by_role('button', name=re.compile('^Записать '))


async def expect_saved(dialog):
    # WebKit suspends exit motion in a background window. An inert sheet is already closed.
    await dialog.page.wait_for_function('''() => !Array.from(document.querySelectorAll('[role="dialog"][aria-label="Новая операция"]'))
        .some(element => !element.closest('[inert]'))''', polling=60, timeout=10000)


async def submit_together(forms, round_number, legacy_race=False):
    # Submit real form handlers without Playwright input redispatch switching active tabs.
    await asyncio.gather(*(button.evaluate('''async (button, options) => {
      const response = await fetch('/_kurs_r36/submit-' + options.round + '?' + options.participant, {cache: 'no-store'});
      if (!response.ok) throw Error('The two form submissions were not synchronized');
      if (options.forceLegacyGap) {
        const original = Storage.prototype.getItem;
        Storage.prototype.getItem = function (key) {
          const raw = original.call(this, key);
          if (key === 'kurs:journal-v11') {
            Storage.prototype.getItem = original;
            // Block after reading the old journal and before setting the replacement.
            const rendezvous = new XMLHttpRequest();
            rendezvous.open('GET', '/_kurs_r36/legacy-cas?' + options.participant, false);
            rendezvous.send();
            if (rendezvous.status !== 204) throw Error('Both old revisions were not read');
          }
          return raw;
        };
      }
      button.click();
      button.click();
    }''', {'round': round_number, 'participant': participant, 'forceLegacyGap': legacy_race})
        for participant, (_, button) in enumerate(forms)))


async def fault_next_write(page, mode):
    await page.evaluate('''mode => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (record, key) {
        const request = original.call(this, record, key);
        if (this.transaction.db.name !== 'kurs-finance-live' || this.name !== 'profile' || key !== 'active') {
          return request;
        }
        IDBObjectStore.prototype.put = original;
        const transaction = this.transaction;
        if (mode === 'abort') {
          transaction.addEventListener('abort', () => { window.kursR36Aborted = true; }, {once: true});
          request.addEventListener('success', () => transaction.abort(), {once: true});
        } else {
          request.addEventListener('success', () => {
            const requestHold = new XMLHttpRequest();
            requestHold.open('GET', '/_kurs_r36/paused-write', false);
            requestHold.send();
          }, {once: true});
        }
        return request;
      };
    }''', mode)


async def check_abort(pages):
    aborted, survivor = pages
    await fault_next_write(aborted, 'abort')
    first, second = await asyncio.gather(expense_form(aborted, 57), expense_form(survivor, 59))
    await submit_together((first, second), 'abort')
    await aborted.wait_for_function('window.kursR36Aborted === true')
    await expect_saved(second[0])
    recovery = aborted.get_by_role('main', name='Восстановление доступа к Курсу')
    failure = aborted.get_by_text(re.compile('^Запись не сохранена'))
    await expect(recovery.or_(failure).first).to_be_visible()


async def check_stale_snapshot(context, origin, writer, new_expense, spent_before, preserve_stale_view):
    stale_view = await open_page(context, origin, preserve_stale_view=preserve_stale_view)
    await stale_view.get_by_role('button', name=re.compile('^Свободно на карте,')).evaluate('button => button.click()')
    draft = stale_view.get_by_role('dialog', name='Зарплатная карта')
    amount = draft.get_by_role('textbox', name='Сумма')
    await amount.fill('10900')
    expense, save = await expense_form(writer, new_expense)
    await save.evaluate('button => button.click()')
    await expect_saved(expense)
    if not preserve_stale_view:
        fresh = START_CARD - (spent_before + new_expense) * 100
        whole, fraction = divmod(fresh, 100)
        shown = r'\s*'.join(str(whole)) + rf'[,\.]\s*{fraction:02d}'
        bank_balance = draft.get_by_text('На карте по учёту', exact=True).locator('..')
        await expect(bank_balance).to_contain_text(re.compile(shown))
    await draft.get_by_role('button', name='Сохранить', exact=True).evaluate('button => button.click()')
    message = 'Данные изменились в другом окне' if preserve_stale_view else 'Данные изменились. Откройте сверку заново'
    await expect(stale_view.get_by_text(re.compile(re.escape(message)))).to_be_visible()
    await expect(draft).to_be_visible()
    await expect(amount).to_have_value('10900')
    await stale_view.close()


async def renderer_pids(browser, pages):
    session = await browser.new_browser_cdp_session()
    marker = 'kurs-r36-test-renderer'
    trace_ready = asyncio.get_running_loop().create_future()
    session.on('Tracing.tracingComplete', lambda event: trace_ready.set_result(event['stream']))
    await session.send('Tracing.start', {'categories': 'devtools.timeline', 'transferMode': 'ReturnAsStream'})
    for index, page in enumerate(pages):
        await page.evaluate('(label) => console.timeStamp(label)', f'{marker}-{index}')
    await session.send('Tracing.end')
    stream = await asyncio.wait_for(trace_ready, 8)
    chunks = []
    while True:
        part = await session.send('IO.read', {'handle': stream})
        chunks.append(b64decode(part['data']) if part.get('base64Encoded') else part['data'].encode())
        if part['eof']:
            break
    await session.send('IO.close', {'handle': stream})
    events = json.loads(b''.join(chunks))['traceEvents']
    tagged = {event['args']['data']['message']: event['pid'] for event in events if event.get('name') == 'TimeStamp'}
    pids = [tagged[f'{marker}-{index}'] for index in range(len(pages))]
    processes = (await session.send('SystemInfo.getProcessInfo'))['processInfo']
    assert set(pids) <= {proc['id'] for proc in processes if proc['type'] == 'renderer'}
    assert len(set(pids)) == len(pages), 'Concurrent test windows should use distinct renderer processes'
    await session.detach()
    return pids


async def check_renderer_crash(browser, pages, paused_write, release_write):
    victim, survivor = pages
    victim_pid, _ = await renderer_pids(browser, pages)
    first, second = await asyncio.gather(expense_form(victim, 61), expense_form(survivor, 63))
    await fault_next_write(victim, 'pause')
    await first[1].evaluate('button => button.click()')
    assert await asyncio.to_thread(paused_write.wait, 8), 'Write did not reach the pre-commit interruption point'
    await second[1].evaluate('button => button.click()')
    async with victim.expect_event('crash', timeout=7000):
        os.kill(victim_pid, signal.SIGKILL)
    release_write.set()
    await expect_saved(second[0])


async def check_from_new_page(context, origin, expected, previous_ids):
    verifier = await open_page(context, origin)
    current_ids = verify_export(await exchange(verifier), expected)
    assert previous_ids <= current_ids, 'A later operation changed an earlier durable identity'
    await verifier.close()
    return current_ids


async def exchange(page):
    await page.get_by_role('button', name='Настройки', exact=True).evaluate('button => button.click()')
    await page.get_by_text('Связь с чатом «Финансы»', exact=True).evaluate('label => label.click()')
    dialog = page.get_by_role('dialog', name=re.compile('Связь с чатом'))
    async with page.expect_download() as download:
        await dialog.get_by_role('button', name='Сохранить', exact=True).evaluate('button => button.click()')
    return json.loads((await (await download.value).path()).read_text(), parse_float=Decimal)


def minor(amount):
    return int(Decimal(amount) * 100)


def verify_export(data, expected):
    assert data['protocolVersion'] == '2.9'
    expenses = data['expenses']
    actual = Counter(row['amount'] for row in expenses)
    assert actual == Counter(expected), (
        f'Durable synthetic expenses after acknowledgement: {dict(actual)}, expected {dict(Counter(expected))}')
    ids = {entry['id'] for entry in expenses}
    assert len(ids) == len(expected), 'Distinct expenses must have distinct IDs'
    operations = data['accountBook']['operations']
    postings = [row for row in operations if row['type'] == 'expense' and row['status'] == 'confirmed']
    assert len(postings) == len(expected), 'One confirmed journal entry must back each expense'
    assert {row['expenseId'] for row in postings} == ids
    assert sum(minor(row['amount']) for row in postings) == sum(expected) * 100
    spent = sum(expected) * 100
    status = data['status']
    assert minor(status['ledger']['card']) == START_CARD - spent
    assert minor(status['lifeFree']) == START_CARD - spent
    assert minor(status['totalCash']) == START_CARD + START_RESERVE - spent
    assert minor(status['week']['spent']) == spent
    assert minor(status['week']['left']) == WEEK_LIMIT - spent
    assert minor(status['ledger']['reserve']) == START_RESERVE
    return ids


async def main(options):
    expect.set_options(timeout=15000)
    async with async_playwright() as playwright:
        browser_type = getattr(playwright, options.engine)
        args = {'args': ['--process-per-tab']} if options.engine == 'chromium' else {}
        executable = os.environ.get('KURS_CHROMIUM_EXECUTABLE')
        if executable and options.engine == 'chromium':
            args['executable_path'] = executable
        elif options.engine == 'chromium':
            args['channel'] = 'chromium'
        browser = await browser_type.launch(**args)
        context = await browser.new_context(**playwright.devices['iPhone 13'], timezone_id='Europe/Moscow',
                                            accept_downloads=True, reduced_motion='reduce', service_workers='block')
        fixture = json.dumps(json.dumps(FIXTURE))
        await context.add_init_script('''
          const OriginalDate = Date;
          const now = OriginalDate.parse('2027-02-08T12:00:00Z');
          const fixedNow = () => now;
          window.Date = new Proxy(OriginalDate, {
            apply: () => new OriginalDate(now).toString(),
            construct: (target, args, actual) => Reflect.construct(target, args.length ? args : [now], actual),
            get: (target, key, receiver) => key === 'now' ? fixedNow : Reflect.get(target, key, receiver),
          });
        ''')
        await context.add_init_script(f"if (location.protocol === 'http:' && localStorage.getItem('kurs') === null) localStorage.setItem('kurs', {fixture});")
        with test_server(options.dist) as (origin, paused_write, release_write):
            # Separate top-level pages in one persistent storage partition, so both see the same origin data.
            pages = [await open_page(context, origin) for _ in range(2)]
            await check_independent_execution(context, pages, options.engine)
            expected = []
            previous_ids = set()
            pairs = [(17, 27)] if options.legacy_race else [(17, 27), (11, 11), (31, 43)]
            for round_number, pair in enumerate(pairs):
                buttons = await asyncio.gather(*(expense_form(page, amount) for page, amount in zip(pages, pair)))
                await submit_together(buttons, round_number, options.legacy_race)
                await asyncio.gather(*(expect_saved(dialog) for dialog, _ in buttons))
                expected.extend(pair)
                previous_ids = await check_from_new_page(context, origin, expected, previous_ids)
                print(f'{options.engine}: both writes survived round {round_number + 1}', flush=True)
            if not options.legacy_race:
                for new_expense, preserve_stale_view in [(47, True), (49, False)]:
                    await check_stale_snapshot(context, origin, pages[1], new_expense, sum(expected), preserve_stale_view)
                    expected.append(new_expense)
                    previous_ids = await check_from_new_page(context, origin, expected, previous_ids)
                print(f'{options.engine}: stale bank snapshot refused with and without background refresh', flush=True)
                await check_abort(pages)
                expected.append(59)
                previous_ids = await check_from_new_page(context, origin, expected, previous_ids)
                print(f'{options.engine}: an interrupted transaction aborted without affecting the other writer', flush=True)
                await pages[0].reload(wait_until='domcontentloaded')
                await expect(pages[0].get_by_role('navigation', name='Разделы')).to_be_visible()
                if options.engine == 'chromium':
                    await check_renderer_crash(browser, pages, paused_write, release_write)
                    expected.append(63)
                    previous_ids = await check_from_new_page(context, origin, expected, previous_ids)
                    print('chromium: renderer crash between request and commit preserved the other operation', flush=True)
            await asyncio.gather(*(page.close() for page in pages))
            recovery = await open_page(context, origin)
            assert verify_export(await exchange(recovery), expected) == previous_ids
            await browser.close()
    print(f'{options.engine}: R36 {len(expected)} committed expenses, unique IDs, totals and reopen verified')


if __name__ == '__main__':
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument('--dist', type=Path, default=Path(__file__).resolve().parents[2] / 'dist')
    cli.add_argument('--engine', choices=('chromium', 'webkit'), default=os.environ.get('KURS_TEST_ENGINE', 'chromium'))
    cli.add_argument('--legacy-race', action='store_true')
    args = cli.parse_args()
    if not (args.dist / 'index.html').is_file():
        cli.error('Build the application or supply --dist with the location of index.html')
    asyncio.run(main(args))
