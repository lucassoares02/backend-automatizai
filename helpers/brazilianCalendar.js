// Calendário comercial brasileiro para sugestões de campanha.
// Datas como texto 'YYYY-MM-DD' (data-calendário local da loja), sem fuso.

const _pad = (n) => String(n).padStart(2, "0");
const ymd = (y, m, d) => `${y}-${_pad(m)}-${_pad(d)}`;

const _toUtc = (date) => {
  const [y, m, d] = date.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
};
const _fromUtc = (ms) => {
  const dt = new Date(ms);
  return ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
};

const addDays = (date, days) => _fromUtc(_toUtc(date) + days * 86400000);
const diffDays = (from, to) => Math.round((_toUtc(to) - _toUtc(from)) / 86400000);
/** 0 = domingo … 6 = sábado. */
const weekdayOf = (date) => new Date(_toUtc(date)).getUTCDay();

/** Domingo de Páscoa (algoritmo de Meeus/Jones/Butcher). */
const easterSunday = (year) => {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return ymd(year, month, day);
};

/** N-ésimo dia da semana do mês (ex.: 2º domingo de maio). */
const nthWeekday = (year, month, weekday, n) => {
  const first = ymd(year, month, 1);
  const offset = (weekday - weekdayOf(first) + 7) % 7;
  return addDays(first, offset + (n - 1) * 7);
};

/** 5º dia útil (seg–sex) do mês — referência popular do pagamento do salário. */
const fifthBusinessDay = (year, month) => {
  let date = ymd(year, month, 1);
  let count = 0;
  for (;;) {
    const wd = weekdayOf(date);
    if (wd !== 0 && wd !== 6) count += 1;
    if (count === 5) return date;
    date = addDays(date, 1);
  }
};

// keywords: termos (sem acento) que ajudam a escolher produtos temáticos.
const _eventsOfYear = (year) => {
  const easter = easterSunday(year);
  return [
    { key: "ano_novo", name: "Ano Novo", date: ymd(year, 1, 1), lead_days: 3, keywords: ["ceia", "champagne", "espumante", "lentilha", "festa", "ano novo"] },
    { key: "carnaval", name: "Carnaval", date: addDays(easter, -47), lead_days: 4, keywords: ["cerveja", "drink", "chopp", "petisco", "porcao", "agua"] },
    { key: "pascoa", name: "Páscoa", date: easter, lead_days: 5, keywords: ["chocolate", "ovo", "colomba", "bacalhau", "peixe", "pascoa", "bombom", "trufa"] },
    { key: "dia_das_maes", name: "Dia das Mães", date: nthWeekday(year, 5, 0, 2), lead_days: 5, keywords: ["bolo", "torta", "cesta", "cafe da manha", "flor", "presente", "kit", "maes"] },
    { key: "namorados", name: "Dia dos Namorados", date: ymd(year, 6, 12), lead_days: 4, keywords: ["casal", "dois", "2 pessoas", "vinho", "fondue", "chocolate", "sobremesa", "romantico", "kit"] },
    { key: "festa_junina", name: "Festa junina", date: ymd(year, 6, 24), lead_days: 7, keywords: ["milho", "pamonha", "quentao", "vinho quente", "canjica", "pacoca", "pe de moleque", "curau", "cocada", "pipoca", "junina"] },
    { key: "ferias_julho", name: "Férias de julho", date: ymd(year, 7, 1), lead_days: 3, keywords: ["kids", "infantil", "familia", "combo", "sorvete", "milkshake"] },
    { key: "dia_dos_pais", name: "Dia dos Pais", date: nthWeekday(year, 8, 0, 2), lead_days: 5, keywords: ["churrasco", "carne", "costela", "cerveja", "picanha", "burger", "hamburguer", "kit", "pais"] },
    { key: "dia_das_criancas", name: "Dia das Crianças", date: ymd(year, 10, 12), lead_days: 5, keywords: ["kids", "infantil", "crianca", "sorvete", "doce", "milkshake", "brinquedo", "mini"] },
    { key: "black_friday", name: "Black Friday", date: addDays(nthWeekday(year, 11, 4, 4), 1), lead_days: 3, keywords: [] },
    { key: "natal", name: "Natal", date: ymd(year, 12, 25), lead_days: 7, keywords: ["natal", "ceia", "panetone", "chocotone", "chester", "peru", "tender", "rabanada", "especial"] },
    { key: "ferias_verao", name: "Férias de verão", date: ymd(year, 12, 20), lead_days: 3, keywords: ["sorvete", "acai", "suco", "agua", "gelado", "picole", "milkshake"] },
  ];
};

/**
 * Datas comemorativas e o "dia do pagamento" (5º dia útil) entre hoje e
 * `windowDays` à frente, mais próximas primeiro. Cada item traz `days_until`
 * e a sugestão de envio (`send_date` = alguns dias antes, nunca no passado).
 */
const upcomingEvents = (today, windowDays = 21) => {
  const year = Number(today.slice(0, 4));
  const events = [..._eventsOfYear(year), ..._eventsOfYear(year + 1)];

  const month = Number(today.slice(5, 7));
  for (const [y, m] of [[year, month], [month === 12 ? year + 1 : year, month === 12 ? 1 : month + 1]]) {
    events.push({ key: `pagamento_${y}_${_pad(m)}`, name: "Início do mês (dia do pagamento)", date: fifthBusinessDay(y, m), lead_days: 0, keywords: [] });
  }

  return events
    .map((e) => {
      const daysUntil = diffDays(today, e.date);
      const sendDate = daysUntil - e.lead_days > 0 ? addDays(e.date, -e.lead_days) : today;
      return { ...e, key: e.key.startsWith("pagamento_") ? e.key : `${e.key}_${e.date.slice(0, 4)}`, days_until: daysUntil, send_date: sendDate };
    })
    .filter((e) => e.days_until >= 0 && e.days_until <= windowDays)
    .sort((a, b) => a.days_until - b.days_until);
};

module.exports = { ymd, addDays, diffDays, weekdayOf, easterSunday, nthWeekday, fifthBusinessDay, upcomingEvents };
