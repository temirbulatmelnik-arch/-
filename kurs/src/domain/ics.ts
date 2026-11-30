// Напоминания через календарь iPhone: файл .ics с событиями и будильниками.
// Calendar alerts are separate from Web Push. Imported entries are snapshots.
import { needsPreparation, type PaymentPreparation, preparationInstant } from './funds';
import { addDays } from './dates';
import { rub } from './money';
import type { CalEvent } from './types';

const amountText = (amount: number, approx: boolean) =>
  `${approx ? '≈' : ''}${new Intl.NumberFormat('ru-RU', { maximumFractionDigits: 2 }).format(amount)} ₽`;

const esc = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\n/g, '\\n');

/** Строки длиннее 75 байт переносятся по RFC 5545 */
function fold(line: string): string {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let cur = '';
  for (const ch of line) {
    if (new TextEncoder().encode(cur + ch).length > (parts.length ? 74 : 75)) { parts.push(cur); cur = ''; }
    cur += ch;
  }
  parts.push(cur);
  return parts.join('\r\n ');
}

export interface IcsOptions {
  hideAmounts: boolean;
  /** за сколько дней до платежа напомнить (0 — в день платежа) */
  remindDays: number[];
  /** ЧЧ:ММ */
  time: string;
  now?: Date;
  baseUrl?: string;
  preparation?: { time: string; groups: PaymentPreparation[]; sweepOn?: string };
}

export function buildIcs(events: CalEvent[], o: IcsOptions): string {
  const stamp = (o.now ?? new Date()).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const [hh, mm] = o.time.split(':').map(Number);
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kurs//RU', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Курс'];
  const utc = (date: string) => date.replace(/[-:]/g, '').replace(/\.\d+/, '');
  for (const e of events) {
    if (o.preparation && e.kind === 'weekly') continue;
    const money = o.hideAmounts ? '' : ` ${rub(e.amount, { approx: e.approx })}`;
    const title = e.kind === 'payment' ? `Курс: ${e.title}${money}` : e.kind === 'weekly' ? `Курс: долить карту жизни` : `Курс: ожидается ${e.title.toLowerCase()}${money}`;
    const start = e.date.replace(/-/g, '');
    const desc = e.kind === 'payment'
      ? `${e.dateMode === 'until' ? 'Внести до этой даты' : 'Дата платежа'}. Просрочка недопустима ни на день. Отметьте оплату в «Курсе».`
      : e.kind === 'weekly' ? 'Вечером перевести из резерва утверждённую сумму на неделю. Свободный остаток остаётся на карте и прибавляется к новому лимиту. Откройте «Курс» → «Закрыть неделю» — он посчитает сумму.'
      : 'Проверьте зачисление в банке. После подтверждения в «Курсе» приложение предложит перевести поступление в резерв.';
    lines.push(
      'BEGIN:VEVENT',
      `UID:kurs-${e.key.replace(/[^a-zA-Z0-9-]/g, '-')}@kurs.local`,
      `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${start}`,
      `DTEND;VALUE=DATE:${addDays(e.date, 1).replace(/-/g, '')}`,
      fold(`SUMMARY:${esc(title)}`),
      fold(`DESCRIPTION:${esc(desc)}`),
      'TRANSP:TRANSPARENT',
    );
    // будильник для события на весь день: смещение от полуночи дня события
    const days = e.kind === 'payment' ? o.remindDays.filter(d => d !== 1 || !o.preparation) : [0];
    for (const d of [...new Set(days)].sort((a, b) => b - a)) {
      const minutes = hh * 60 + mm - d * 24 * 60;
      const sign = minutes < 0 ? '-' : '';
      const abs = Math.abs(minutes);
      lines.push('BEGIN:VALARM', 'ACTION:DISPLAY', fold(`DESCRIPTION:${esc(title)}`), `TRIGGER:${sign}P${Math.floor(abs / 1440) ? `${Math.floor(abs / 1440)}D` : ''}T${Math.floor((abs % 1440) / 60)}H${abs % 60}M`, 'END:VALARM');
    }
    lines.push('END:VEVENT');
  }
  if (o.preparation) {
    const after = stamp;
    const addReminder = (uid: string, date: string, title: string, desc: string, key: string) => {
      const time = utc(preparationInstant(date, o.preparation!.time));
      if (time > after) {
        const link = o.baseUrl ? new URL(o.baseUrl) : undefined;
        if (link) link.hash = 'kurs-payment=' + encodeURIComponent(key);
        lines.push(...timedReminder(uid, stamp, time, title, desc, link?.href));
      }
    };
    for (const group of o.preparation.groups) {
      if (!needsPreparation(group)) continue;
      const when = addDays(group.remindDate, 1) === group.date ? 'Завтра обязательный платёж' : 'Подготовить обязательный платёж';
      const summary = `Курс · ${when}${o.hideAmounts ? '' : ' ' + amountText(group.total, group.events.some(e => e.approx))}`;
      const detail = o.hideAmounts ? '' : `${group.events.map(e => e.title).join(', ')}. `;
      const route = group.accountId ? (!o.hideAmounts && group.toFund != null && group.toFund > 0
        ? `Из резерва на карту жизни требуется ${amountText(group.toFund, group.events.some(e => e.approx))}.`
        : 'Проверьте остаток и перевод в «Курсе».') : 'Уточните счёт списания в банке.';
      addReminder(`prepare-${group.date}-${encodeURIComponent(group.accountId ?? 'unassigned')}`, group.remindDate, summary, detail + route, group.accountId ? `prepare:${group.date}` : group.events[0].key);
    }
    if (o.preparation.sweepOn) addReminder(`income-reserve-${o.preparation.sweepOn}`, o.preparation.sweepOn,
      'Курс · Перевести поступление в резерв', 'Проверьте сумму на карте жизни и подтвердите только выполненный перевод.', 'sweep:life');
    for (const e of events.filter(e => e.kind === 'weekly')) {
      addReminder(`weekly-${e.key.replace(/[^a-zA-Z0-9-]/g, '-')}`, e.date, 'Курс · Пополнить бюджет новой недели',
        'Откройте «Курс» и проверьте, сколько перевести из резерва на основную карту.', e.key);
    }
  }
  lines.push('END:VCALENDAR', '');
  return lines.join('\r\n');
}

function timedReminder(id: string, stamp: string, start: string, title: string, desc: string, url?: string): string[] {
  return ['BEGIN:VEVENT', fold(`UID:kurs-${id}@kurs.local`), `DTSTAMP:${stamp}`, `DTSTART:${start}`, 'DURATION:PT5M',
    fold(`SUMMARY:${esc(title)}`), fold(`DESCRIPTION:${esc(desc)}`), ...(url ? [fold(`URL:${url}`)] : []), 'TRANSP:TRANSPARENT',
    'BEGIN:VALARM', 'ACTION:DISPLAY', fold(`DESCRIPTION:${esc(title)}`), 'TRIGGER:PT0S', 'END:VALARM', 'END:VEVENT'];
}

export function calendarTest(now = new Date()): string {
  const utc = (date: Date) => date.toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const stamp = utc(now);
  const start = utc(new Date(now.getTime() + 180_000));
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Kurs//RU', 'METHOD:PUBLISH',
    ...timedReminder(`test-${stamp}`, stamp, start, 'Курс · Проверка уведомления Календаря', 'Это тест системного уведомления Календаря.'),
    'END:VCALENDAR', ''].join('\r\n');
}

export function downloadFile(name: string, content: string | Blob, type: string) {
  const blob = content instanceof Blob ? content : new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
