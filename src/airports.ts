// Аэропорты для быстрого выбора. Основной список — направления Centrum Air (словарь «код → город»
// с centrum-air.com, декабрь 2026); свои направления пользователь добавляет сам — они хранятся в аккаунте.

export interface Airport {
  code: string;
  city: string;
  region: 'uz' | 'intl';
}

const UZ = ['TAS', 'SKD', 'BHK', 'UGC', 'NMA', 'FEG', 'AZN', 'TMJ'];

/** Направления Centrum Air (centrum-air.com). */
export const CENTRUM_AIRPORTS: Airport[] = (
  [
    ['TAS', 'Ташкент'],
    ['SKD', 'Самарканд'],
    ['BHK', 'Бухара'],
    ['UGC', 'Ургенч'],
    ['NMA', 'Наманган'],
    ['FEG', 'Фергана'],
    ['AZN', 'Андижан'],
    ['TMJ', 'Термез'],
    ['ALA', 'Алматы'],
    ['AMM', 'Амман'],
    ['AYT', 'Анталия'],
    ['ATZ', 'Асьют'],
    ['GYD', 'Баку'],
    ['BUS', 'Батуми'],
    ['FRU', 'Бишкек'],
    ['VNO', 'Вильнюс'],
    ['DEL', 'Дели'],
    ['JED', 'Джидда'],
    ['DXB', 'Дубай'],
    ['IKU', 'Иссык-Куль'],
    ['KWI', 'Кувейт'],
    ['MLE', 'Мале'],
    ['VKO', 'Москва'],
    ['OVB', 'Новосибирск'],
    ['OSS', 'Ош'],
    ['RKT', 'Рас-эль-Хайма'],
    ['LED', 'Санкт-Петербург'],
    ['IST', 'Стамбул'],
    ['TBS', 'Тбилиси'],
    ['TZX', 'Трабзон'],
    ['HMB', 'Хамбантота'],
    ['HRG', 'Хургада'],
    ['SSH', 'Шарм-эль-Шейх'],
  ] as const
).map(([code, city]) => ({ code, city, region: UZ.includes(code) ? 'uz' : 'intl' }));

/** Названия для частых кодов вне списка Centrum Air — чтобы свои направления тоже были с городом. */
const EXTRA: Record<string, string> = {
  KUF: 'Самара',
  KZN: 'Казань',
  SVX: 'Екатеринбург',
  DME: 'Москва',
  SVO: 'Москва',
  KRR: 'Краснодар',
  UFA: 'Уфа',
  AER: 'Сочи',
  MRV: 'Минеральные Воды',
  GOJ: 'Нижний Новгород',
  CEK: 'Челябинск',
  TJM: 'Тюмень',
  KJA: 'Красноярск',
  PEE: 'Пермь',
  VOZ: 'Воронеж',
  ROV: 'Ростов-на-Дону',
  NCU: 'Нукус',
  KSQ: 'Карши',
  NVI: 'Навои',
  ICN: 'Сеул',
  URC: 'Урумчи',
  PKX: 'Пекин',
  PEK: 'Пекин',
  CAN: 'Гуанчжоу',
  DOH: 'Доха',
  SHJ: 'Шарджа',
  AUH: 'Абу-Даби',
  MED: 'Медина',
  NQZ: 'Астана',
  CIT: 'Шымкент',
  DYU: 'Душанбе',
  LBD: 'Худжанд',
  ASB: 'Ашхабад',
  EVN: 'Ереван',
  MSQ: 'Минск',
  FRA: 'Франкфурт',
  LHR: 'Лондон',
  CDG: 'Париж',
  HKG: 'Гонконг',
  BKK: 'Бангкок',
  KUL: 'Куала-Лумпур',
};

const BY_CODE = new Map(CENTRUM_AIRPORTS.map((a) => [a.code, a.city]));

export function cityOf(code: string): string {
  return BY_CODE.get(code) ?? EXTRA[code] ?? '';
}

export const isCentrum = (code: string) => BY_CODE.has(code);

/** Поиск по коду или городу (без учёта регистра и «ё»). */
export function matchAirport(code: string, query: string): boolean {
  const q = query.trim().toLowerCase().replace(/ё/g, 'е');
  if (!q) return true;
  return code.toLowerCase().startsWith(q) || cityOf(code).toLowerCase().replace(/ё/g, 'е').includes(q);
}
