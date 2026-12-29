// Aniversário do cliente (clients.birth_date, opcional) — funções puras.
//
// A data é guardada como DATE ('YYYY-MM-DD'). O ano pode ser desconhecido:
// quem informa só dia/mês grava o ano 1900 (BIRTH_UNKNOWN_YEAR) e as regras
// abaixo só olham dia e mês.

const BIRTH_UNKNOWN_YEAR = 1900;
const BIRTHDAY_WEEK_DAYS = 7; // "aniversariantes da semana" = hoje + próximos 6 dias

const _pad = (n) => String(n).padStart(2, "0");
const _isLeap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
const _daysInMonth = (y, m) => [31, _isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1];

const _todayBrazil = () =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

/**
 * Normaliza a data de nascimento enviada pelo cliente/painel.
 * Aceita 'YYYY-MM-DD', 'DD/MM/AAAA' e 'DD/MM' (sem ano). Retorna
 * 'YYYY-MM-DD', `null` para vazio, ou lança 400 com `strict` quando inválida.
 */
const parseBirthDate = (raw, { strict = false, today = _todayBrazil() } = {}) => {
  if (raw === undefined || raw === null) return null;
  const text = String(raw).trim();
  if (!text) return null;
  let y;
  let m;
  let d;
  let match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/);
  if (match) [, y, m, d] = match.map(Number);
  else if ((match = text.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/))) [, d, m, y] = match.map(Number);
  else if ((match = text.match(/^(\d{1,2})\/(\d{1,2})$/))) {
    [, d, m] = match.map(Number);
    y = BIRTH_UNKNOWN_YEAR;
  }
  const currentYear = Number(String(today).slice(0, 4));
  const valid =
    y && m >= 1 && m <= 12 && d >= 1 &&
    // 29/02 sem ano é aceito (ano 1900 não é bissexto, então guardamos 2000).
    (d <= _daysInMonth(y, m) || (y === BIRTH_UNKNOWN_YEAR && m === 2 && d === 29)) &&
    y >= BIRTH_UNKNOWN_YEAR && y <= currentYear + 1;
  if (!valid) {
    if (strict) throw Object.assign(new Error("Data de nascimento inválida."), { status: 400 });
    return null;
  }
  if (y === BIRTH_UNKNOWN_YEAR && m === 2 && d === 29) y = 2000;
  const value = `${y}-${_pad(m)}-${_pad(d)}`;
  if (value > today) {
    if (strict) throw Object.assign(new Error("Data de nascimento no futuro."), { status: 400 });
    return null;
  }
  return value;
};

/** Mês (1-12) e dia do aniversário, ou null. */
const _monthDay = (birthDate) => {
  const match = String(birthDate || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? { m: Number(match[2]), d: Number(match[3]) } : null;
};

/** Faz aniversário no mês de `today`? */
const isBirthdayMonth = (birthDate, today = _todayBrazil()) => {
  const md = _monthDay(birthDate);
  return Boolean(md && md.m === Number(String(today).slice(5, 7)));
};

/**
 * Dias até o próximo aniversário (0 = hoje). 29/02 conta em 28/02 nos anos
 * não bissextos. null sem data.
 */
const daysUntilBirthday = (birthDate, today = _todayBrazil()) => {
  const md = _monthDay(birthDate);
  if (!md) return null;
  const [ty, tm, td] = String(today).slice(0, 10).split("-").map(Number);
  const start = Date.UTC(ty, tm - 1, td);
  for (const year of [ty, ty + 1]) {
    const day = md.m === 2 && md.d === 29 && !_isLeap(year) ? 28 : md.d;
    const date = Date.UTC(year, md.m - 1, day);
    if (date >= start) return Math.round((date - start) / 86400000);
  }
  return null;
};

/** Faz aniversário de hoje até os próximos 6 dias? */
const isBirthdayWeek = (birthDate, today = _todayBrazil()) => {
  const days = daysUntilBirthday(birthDate, today);
  return days !== null && days < BIRTHDAY_WEEK_DAYS;
};

/**
 * DATE do Postgres → 'YYYY-MM-DD'. O driver `pg` devolve DATE como Date à
 * meia-noite LOCAL do processo; por isso usamos os getters locais.
 */
const formatBirthDate = (value) => {
  if (value === undefined || value === null || value === "") return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return `${value.getFullYear()}-${_pad(value.getMonth() + 1)}-${_pad(value.getDate())}`;
  }
  const match = String(value).match(/^(\d{4}-\d{2}-\d{2})/);
  return match ? match[1] : null;
};

/** Normaliza `birth_date` de uma linha de clients (in-place) e a devolve. */
const withBirthDate = (row) => {
  if (row && Object.prototype.hasOwnProperty.call(row, "birth_date")) row.birth_date = formatBirthDate(row.birth_date);
  return row;
};

module.exports = {
  BIRTH_UNKNOWN_YEAR,
  formatBirthDate,
  withBirthDate,
  BIRTHDAY_WEEK_DAYS,
  parseBirthDate,
  isBirthdayMonth,
  isBirthdayWeek,
  daysUntilBirthday,
  todayBrazil: _todayBrazil,
};
